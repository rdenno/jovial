import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { ArrowLeft, ChevronDown, ChevronUp, Headphones, Loader2, TriangleAlert, X } from 'lucide-react'
import { clsx } from 'clsx'
import type { Quality } from '../api/ganymede'
import { useCapabilities, useYoutubeVideo } from '../api/hooks'
import { useSkips } from '../api/skips'
import { youtubeHlsUrl, youtubeMediaUrl, youtubeThumbUrl, ytKey } from '../api/youtube'
import { PlayerControls } from '../components/PlayerControls'
import { SkipPrompt } from '../components/SkipPrompt'
import { SyncIndicator } from '../components/SyncIndicator'
import { YoutubeMenu } from '../components/VodMenu'
import { formatDate, formatDuration } from '../lib/format'
import { attachFragmentedMp4 } from '../lib/fmp4Mse'
import { attachHls } from '../lib/hlsPlayer'
import { useProgressSync } from '../lib/progress'
import { CHAT_DEFAULTS, PLAYER_DEFAULTS, loadJson, saveJson, type PlayerPrefs } from '../lib/storage'

const PLAYER_KEY = 'jovial.player'
const IDLE_MS = 3000
const NOOP = () => {}

type FsVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void }

/** "1080" height -> "Native (1080p)"; unknown -> "Native". */
function sourceQualityLabel(height: number | null | undefined): string {
  return height && height > 0 ? `Native (${height}p)` : 'Native'
}

/** Turns URLs in plain text into links (http/https only). */
function linkify(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /https?:\/\/[^\s<>"')\]]+/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    let url = m[0]
    // Trailing punctuation usually belongs to the sentence, not the URL.
    const trail = /[.,;:!?]+$/.exec(url)
    if (trail) url = url.slice(0, -trail[0].length)
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(
      <a key={m.index} href={url} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
        {url}
      </a>,
    )
    last = m.index + url.length
    re.lastIndex = last
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export default function YoutubePlayerScreen() {
  const { videoId } = useParams<{ videoId: string }>()
  const navigate = useNavigate()
  const [search] = useSearchParams()
  const tParam = search.get('t')
  const startAt = useMemo(() => {
    if (tParam === null) return null
    const n = Number(tParam)
    return Number.isFinite(n) && n >= 0 ? n : null
  }, [tParam])

  const videoQuery = useYoutubeVideo(videoId)
  const video = videoQuery.data
  const src = video ? youtubeMediaUrl(video) : ''
  const ready = !!video && !!src
  const skips = useSkips(videoId && ytKey(videoId))

  // Quality: the original file (normal MP4, played directly) or a lower-quality HLS transcode.
  const caps = useCapabilities()
  const [quality, setQuality] = useState<Quality>('source')
  useEffect(() => setQuality('source'), [videoId])
  const availableQualities = useMemo(
    () => (video ? (['360p', 'audio'] as const).filter((q) => caps.qualities.includes(q) && youtubeHlsUrl(video, q)) : []),
    [video, caps.qualities],
  )
  const hlsSrc = video && quality !== 'source' ? youtubeHlsUrl(video, quality) : ''
  const pendingRestore = useRef<{ time: number; play: boolean } | null>(null)

  const videoRef = useRef<HTMLVideoElement>(null)
  const containerRef = useRef<HTMLElement>(null)
  const sync = useProgressSync({
    vodId: videoId ?? '',
    videoRef,
    durationSec: video?.durationSec ?? 0,
    ready,
    startAt,
    source: 'youtube',
  })

  const [paused, setPaused] = useState(true)
  const [idle, setIdle] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [videoError, setVideoError] = useState<string | null>(null)
  const [descOpen, setDescOpen] = useState(false)
  const idleTimer = useRef<number | undefined>(undefined)
  useEffect(() => setDescOpen(false), [videoId])

  useEffect(() => {
    document.title = video ? `${video.title} · Jovial` : 'Jovial'
    return () => {
      document.title = 'Jovial'
    }
  }, [video])

  const handleFail = useCallback(
    (message?: string) => {
      const v = videoRef.current
      setVideoError(message || v?.error?.message || (quality === 'source' ? 'This video could not be played.' : 'This quality could not be played.'))
    },
    [quality],
  )
  const handleFailRef = useRef(handleFail)
  handleFailRef.current = handleFail

  useEffect(() => {
    const v = videoRef.current
    if (!v || !ready) return
    setVideoError(null)
    // After a quality switch, continue where the previous source was.
    const restore = pendingRestore.current
    pendingRestore.current = null
    const onMeta = () => {
      if (!restore) return
      v.currentTime = restore.time
      if (restore.play) void v.play().catch(() => {})
    }
    if (restore) v.addEventListener('loadedmetadata', onMeta, { once: true })
    const handle = hlsSrc
      ? attachHls(v, hlsSrc, {
          startAt: restore?.time,
          onError: (e) => setVideoError(e.name === 'SessionExpiredError' ? 'Session expired.' : e.message),
        })
      : // Normal MP4 (not fragmented): no MSE path, the browser plays the URL directly.
        attachFragmentedMp4(v, src, {
          forceNative: true,
          onError: (e) => (e.name === 'SessionExpiredError' ? setVideoError('Session expired.') : handleFailRef.current(e.message)),
        })
    return () => {
      v.removeEventListener('loadedmetadata', onMeta)
      handle.destroy()
    }
  }, [ready, src, hlsSrc])

  const changeQuality = useCallback((q: Quality) => {
    const v = videoRef.current
    if (v && v.readyState >= 1) pendingRestore.current = { time: v.currentTime, play: !v.paused }
    setQuality(q)
  }, [])

  // Volume is shared with the Twitch player (localStorage).
  useEffect(() => {
    const v = videoRef.current
    if (!v || !ready) return
    const prefs = loadJson<PlayerPrefs>(PLAYER_KEY, PLAYER_DEFAULTS)
    v.volume = Math.min(1, Math.max(0, prefs.volume))
    v.muted = prefs.muted
    const onVol = () => saveJson(PLAYER_KEY, { volume: v.volume, muted: v.muted })
    const onPlay = () => setPaused(false)
    const onPause = () => setPaused(true)
    v.addEventListener('volumechange', onVol)
    v.addEventListener('play', onPlay)
    v.addEventListener('pause', onPause)
    return () => {
      v.removeEventListener('volumechange', onVol)
      v.removeEventListener('play', onPlay)
      v.removeEventListener('pause', onPause)
    }
  }, [ready])

  useEffect(() => {
    const on = () => setIsFullscreen(document.fullscreenElement === containerRef.current)
    document.addEventListener('fullscreenchange', on)
    return () => document.removeEventListener('fullscreenchange', on)
  }, [])

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    if (document.fullscreenElement) void document.exitFullscreen()
    else if (el.requestFullscreen) void el.requestFullscreen().catch(() => {})
    else (videoRef.current as FsVideo | null)?.webkitEnterFullscreen?.() // iPhone Safari: video only
  }, [])

  const wake = useCallback(() => {
    setIdle(false)
    window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS)
  }, [])
  useEffect(() => () => window.clearTimeout(idleTimer.current), [])

  // Keyboard (same keys as the Twitch player, minus chat)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const v = videoRef.current
      if (!v) return
      const seek = (d: number) => {
        const max = Number.isFinite(v.duration) ? v.duration : Infinity
        v.currentTime = Math.min(max, Math.max(0, v.currentTime + d))
      }
      let handled = true
      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          if (v.paused) void v.play().catch(() => {})
          else v.pause()
          break
        case 'j':
        case 'J':
          seek(-10)
          break
        case 'l':
        case 'L':
          seek(10)
          break
        case 'ArrowLeft':
          seek(-5)
          break
        case 'ArrowRight':
          seek(5)
          break
        case 'ArrowUp':
          v.volume = Math.min(1, v.volume + 0.05)
          v.muted = false
          break
        case 'ArrowDown':
          v.volume = Math.max(0, v.volume - 0.05)
          break
        case 'f':
        case 'F':
          toggleFullscreen()
          break
        case 'm':
        case 'M':
          v.muted = !v.muted
          break
        default:
          handled = false
      }
      if (handled) {
        e.preventDefault()
        wake()
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' && (e.target as HTMLElement | null)?.tagName === 'BUTTON') e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [toggleFullscreen, wake])

  const lastPointer = useRef<string>('mouse')
  const controlsVisible = !idle || paused || menuOpen
  const chapters = useMemo(() => (video?.chapters ?? []).map((c) => ({ start: c.start, title: c.title })), [video])
  const description = useMemo(() => (video?.description ?? '').trim(), [video])

  if (videoQuery.isPending) {
    return (
      <div className="grid place-items-center py-32">
        <Loader2 className="size-6 animate-spin text-accent" />
      </div>
    )
  }
  if (videoQuery.isError || !video) {
    return (
      <div className="mx-auto max-w-md py-24 text-center">
        <TriangleAlert className="mx-auto mb-2 size-6 text-red-400" />
        <p className="text-sm text-muted">Could not load this video.</p>
        <Link to="/?source=youtube" className="mt-3 inline-block text-accent underline">
          Back to the library
        </Link>
      </div>
    )
  }

  const thumb = youtubeThumbUrl(video)

  return (
    <div className="mx-auto max-w-[2000px] px-0 sm:px-3 sm:py-3">
      <section
        ref={containerRef}
        className={clsx(
          'relative overflow-hidden bg-black text-white sm:rounded-xl',
          isFullscreen ? 'h-dvh w-screen rounded-none' : 'aspect-video max-h-[calc(100dvh-8.5rem)] min-h-[200px] w-full',
          idle && !paused && 'cursor-none',
        )}
        onPointerMove={wake}
        onPointerDown={(e) => {
          lastPointer.current = e.pointerType
          wake()
        }}
      >
        <video
          ref={videoRef}
          playsInline
          preload="metadata"
          className="absolute inset-0 size-full bg-black object-contain"
          onClick={() => {
            const v = videoRef.current
            if (!v) return
            // On touch, the first tap only reveals the controls.
            if (lastPointer.current === 'touch' && idle && !v.paused) return
            if (v.paused) void v.play().catch(() => {})
            else v.pause()
          }}
          onDoubleClick={toggleFullscreen}
          onError={() => handleFail()}
          onPlaying={() => setVideoError(null)}
        />

        {quality === 'audio' && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center overflow-hidden">
            {thumb && <img src={thumb} alt="" className="absolute inset-0 size-full object-cover opacity-25 blur-sm" />}
            <div className="relative flex items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-sm text-white/90">
              <Headphones className="size-4" />
              Audio only
            </div>
          </div>
        )}

        {videoError && (
          <div className="absolute inset-0 z-10 grid place-items-center bg-black/70 p-6 text-center">
            <div>
              <TriangleAlert className="mx-auto mb-2 size-6 text-red-400" />
              <p className="text-sm">{videoError}</p>
              {quality !== 'source' ? (
                <button onClick={() => changeQuality('source')} className="mt-2 text-sm font-semibold text-accent hover:underline">
                  Switch back to native quality
                </button>
              ) : (
                <p className="mt-1 text-xs text-white/60">If you were signed out, reload the page.</p>
              )}
            </div>
          </div>
        )}

        {sync.resumedAtSec !== null && (
          <div className="absolute left-3 top-3 z-20 flex items-center gap-3 rounded-lg bg-black/80 px-3 py-2 text-sm backdrop-blur">
            <span>Resumed at {formatDuration(sync.resumedAtSec)}</span>
            <button onClick={sync.startOver} className="font-semibold text-accent hover:underline">
              Start over
            </button>
            <button aria-label="Dismiss" onClick={sync.dismissResume} className="text-white/60 hover:text-white">
              <X className="size-4" />
            </button>
          </div>
        )}

        <SkipPrompt videoRef={videoRef} ready={ready} segments={skips} controlsVisible={controlsVisible} />

        <PlayerControls
          videoRef={videoRef}
          ready={ready}
          fallbackDuration={video.durationSec}
          sprites={null}
          chat={CHAT_DEFAULTS}
          onChat={NOOP}
          hideChat
          chapters={chapters}
          skips={skips}
          isFullscreen={isFullscreen}
          onToggleFullscreen={toggleFullscreen}
          visible={controlsVisible}
          onMenuOpen={setMenuOpen}
          quality={quality}
          sourceLabel={sourceQualityLabel(video.height)}
          availableQualities={availableQualities}
          onQuality={changeQuality}
        />
      </section>

      <div className="px-3 py-4 sm:px-1">
        <div className="flex items-start gap-3">
          <Link to="/?source=youtube" aria-label="Back to library" className="mt-0.5 rounded-lg p-1.5 text-muted hover:bg-surface hover:text-white">
            <ArrowLeft className="size-5" />
          </Link>
          <div className="min-w-0 flex-1">
            <h1 className="text-lg font-semibold leading-snug">{video.title}</h1>
            <p className="mt-1 text-sm text-muted">
              <span className="text-accent">{video.channel}</span>
              {' · '}
              {formatDate(new Date(video.publishedAt).toISOString())}
              {video.durationSec > 0 && <> · {formatDuration(video.durationSec)}</>}
              {video.height ? <> · {video.height}p</> : null}
            </p>
          </div>
          <SyncIndicator status={sync.status} />
          <YoutubeMenu video={video} mode="delete-only" onDeleted={() => navigate('/?source=youtube')} className="shrink-0" />
        </div>

        {chapters.length > 0 && (
          <ul className="mt-4 flex flex-wrap gap-2">
            {chapters.map((c, i) => (
              <li key={i}>
                <button
                  onClick={() => {
                    const v = videoRef.current
                    if (v) v.currentTime = c.start
                  }}
                  className="rounded-full border border-line bg-surface px-3 py-1 text-xs text-muted hover:border-accent/60 hover:text-white"
                >
                  <span className="tabular-nums text-accent">{formatDuration(c.start)}</span> {c.title}
                </button>
              </li>
            ))}
          </ul>
        )}

        {description && (
          <div className="mt-4 rounded-xl border border-line bg-surface p-3 text-sm">
            <div className={clsx('whitespace-pre-wrap break-words', !descOpen && 'line-clamp-3')}>{linkify(description)}</div>
            <button
              onClick={() => setDescOpen((o) => !o)}
              aria-expanded={descOpen}
              className="mt-2 flex items-center gap-1 text-xs font-semibold text-accent hover:underline"
            >
              {descOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              {descOpen ? 'Show less' : 'Show more'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
