import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '../api/hooks'
import { beaconProgress, DEVICE, getProgress, putProgress, vodKey } from '../api/sync'
import { ytKey } from '../api/youtube'
import type { ProgressItem, ProgressWrite } from '../api/types'
import { isResumable } from './format'

export type SyncStatus = 'idle' | 'saving' | 'ok' | 'error'

/** VODs deleted in this tab: never write progress for them again (leaving the player would recreate the row). */
const deletedVods = new Set<string>()
export const markDeleted = (vodId: string) => void deletedVods.add(vodId)

const PUSH_INTERVAL_MS = 10_000
const SEEK_SETTLE_MS = 1000
const RESUME_WAIT_MS = 2000

interface Options {
  vodId: string
  videoRef: RefObject<HTMLVideoElement | null>
  /** VOD duration in seconds from Ganymede (fallback until the video reports its own). */
  durationSec: number
  /** True once the <video> element is mounted with its source. */
  ready: boolean
  /** Explicit start time from ?t= (seconds); wins over synced progress. */
  startAt: number | null
  /** Which library the id belongs to (progress key prefix and cache). Default: Ganymede. */
  source?: 'ganymede' | 'youtube'
}

/**
 * Cross-device progress: resume from the synced position on open, then push the position every
 * ~10 s while playing, on pause, after a seek settles, and when the page is hidden/closed.
 * Sync failures only flip the status indicator; they never touch playback.
 */
export function useProgressSync({ vodId, videoRef, durationSec, ready, startAt, source = 'ganymede' }: Options) {
  const qc = useQueryClient()
  const keyOf = source === 'youtube' ? ytKey : vodKey
  const cacheKey = source === 'youtube' ? queryKeys.ytProgress : queryKeys.progress
  const [status, setStatus] = useState<SyncStatus>('idle')
  const [resumedAtSec, setResumedAtSec] = useState<number | null>(null)
  const resolved = useRef(false) // resume decision applied; safe to start pushing
  const dirty = useRef(false) // user actually played/seeked: don't overwrite synced progress by just opening
  const lastPushed = useRef(-1)
  const durRef = useRef(durationSec)
  durRef.current = durationSec
  // Kept after unmount: React clears videoRef before passive cleanups run, but we still want the
  // final position when the player route is left.
  const elRef = useRef<HTMLVideoElement | null>(null)

  const build = useCallback((): ProgressWrite | null => {
    const v = elRef.current
    if (deletedVods.has(vodId) || !v || !resolved.current || !dirty.current) return null
    // No source loaded (e.g. mid quality switch): currentTime is 0 and means nothing
    if (v.readyState < 1) return null
    const pos = v.currentTime
    if (!Number.isFinite(pos)) return null
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : durRef.current
    const ended = v.ended || (dur > 0 && pos >= dur * 0.95)
    return {
      position_ms: Math.round(pos * 1000),
      duration_ms: dur > 0 ? Math.round(dur * 1000) : null,
      watched: ended,
      updated_at: Date.now(),
      device: DEVICE,
    }
  }, [vodId])

  const mirrorToCache = useCallback(
    (body: ProgressWrite) => {
      qc.setQueryData<Map<string, ProgressItem>>(cacheKey, (old) => {
        const next = new Map(old ?? [])
        next.set(vodId, {
          key: keyOf(vodId),
          position_ms: body.position_ms,
          duration_ms: body.duration_ms ?? null,
          watched: body.watched ?? false,
          updated_at: body.updated_at ?? Date.now(),
          device: DEVICE,
        })
        return next
      })
    },
    [qc, vodId, cacheKey, keyOf],
  )

  const push = useCallback(
    (force = false) => {
      const body = build()
      if (!body) return
      if (!force && body.position_ms === lastPushed.current) return
      lastPushed.current = body.position_ms
      mirrorToCache(body)
      setStatus('saving')
      putProgress(keyOf(vodId), body)
        .then(() => setStatus('ok'))
        .catch(() => setStatus('error'))
    },
    [build, mirrorToCache, vodId, keyOf],
  )

  // Resume
  useEffect(() => {
    if (!ready) return
    const video = videoRef.current
    if (!video) return
    elRef.current = video
    resolved.current = false
    dirty.current = false
    lastPushed.current = -1
    setResumedAtSec(null)

    let cancelled = false
    let applied = false
    let metaLoaded = video.readyState >= 1
    let target: number | null = null
    const ctrl = new AbortController()

    const apply = () => {
      if (cancelled || applied || target === null || !metaLoaded) return
      applied = true
      if (target > 0) video.currentTime = target
      resolved.current = true
      void video.play().catch(() => {
        /* autoplay may be blocked; the user can press play */
      })
    }
    const onMeta = () => {
      metaLoaded = true
      apply()
    }
    video.addEventListener('loadedmetadata', onMeta)

    if (startAt !== null) {
      target = startAt
    } else {
      const timer = window.setTimeout(() => {
        if (target === null) {
          target = 0
          apply()
        }
      }, RESUME_WAIT_MS)
      getProgress(keyOf(vodId), ctrl.signal)
        .then((item) => {
          if (cancelled || target !== null) return
          setStatus('ok')
          if (item && isResumable(item.position_ms, durRef.current, item.watched)) {
            target = item.position_ms / 1000
            setResumedAtSec(target)
          } else {
            target = 0
          }
        })
        .catch(() => {
          if (!cancelled && target === null) {
            setStatus('error')
            target = 0
          }
        })
        .finally(() => {
          window.clearTimeout(timer)
          apply()
        })
    }
    apply()

    return () => {
      cancelled = true
      ctrl.abort()
      video.removeEventListener('loadedmetadata', onMeta)
    }
  }, [ready, vodId, startAt, videoRef, keyOf])

  // Push triggers
  useEffect(() => {
    if (!ready) return
    const video = videoRef.current
    if (!video) return
    let settle: number | undefined

    const onPlaying = () => {
      dirty.current = true
    }
    const onPause = () => push(true)
    const onEnded = () => push(true)
    const onSeeked = () => {
      if (!resolved.current) return
      dirty.current = true
      window.clearTimeout(settle)
      settle = window.setTimeout(() => push(), SEEK_SETTLE_MS)
    }
    const interval = window.setInterval(() => {
      if (!video.paused && !video.seeking) push()
    }, PUSH_INTERVAL_MS)

    const beacon = () => {
      const body = build()
      if (body) beaconProgress(keyOf(vodId), body)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') beacon()
    }

    video.addEventListener('playing', onPlaying)
    video.addEventListener('pause', onPause)
    video.addEventListener('ended', onEnded)
    video.addEventListener('seeked', onSeeked)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', beacon)
    return () => {
      window.clearInterval(interval)
      window.clearTimeout(settle)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('ended', onEnded)
      video.removeEventListener('seeked', onSeeked)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', beacon)
      // Leaving the player (route change): save where we stopped.
      push(true)
    }
  }, [ready, vodId, videoRef, push, build, keyOf])

  const startOver = useCallback(() => {
    const v = videoRef.current
    if (v) v.currentTime = 0
    setResumedAtSec(null)
  }, [videoRef])

  return { status, resumedAtSec, dismissResume: () => setResumedAtSec(null), startOver }
}
