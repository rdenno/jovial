import { useEffect, useState, type RefObject } from 'react'
import { fetchChatRange, fetchChatSeek } from '../api/ganymede'
import type { ChatComment } from '../api/types'

// Same numbers as the Android PlayerViewModel.
const FETCH_WINDOW = 30 // seconds of chat fetched ahead of playback
const PREFETCH_MARGIN = 15 // top up once fewer than this many buffered seconds remain
const MAX_VISIBLE = 150
const RETRY_DELAY_MS = 3000

/**
 * Buffers chat ahead of playback and reveals each message once playback reaches its offset.
 * A jump larger than ~3 s (or an explicit seek) throws the buffer away and reloads around the
 * new position. Mirrors PlayerViewModel.onPlaybackPositionUpdate on Android.
 */
export class ChatBuffer {
  private buffer: ChatComment[] = []
  private bufferedUntil = -1
  private lastSynced = -1
  private generation = 0
  private prefetching = false
  private retryAt = 0
  private holding = false
  private ctrl = new AbortController()
  private shown: ChatComment[] = []

  constructor(
    private vodId: string,
    private onMessages: (messages: ChatComment[]) => void,
  ) {}

  /** While the user is dragging the seek bar, ignore ticks; release() then reloads. */
  hold() {
    this.holding = true
    this.cancel()
  }

  release(currentSeconds: number, rate = 1) {
    this.holding = false
    this.lastSynced = -1
    this.tick(currentSeconds, rate)
  }

  tick(current: number, rate = 1) {
    if (this.holding || !Number.isFinite(current)) return
    const jumpLimit = 3 * Math.max(1, rate)
    if (this.lastSynced < 0 || Math.abs(current - this.lastSynced) > jumpLimit) {
      this.load(current)
      return
    }
    this.lastSynced = current
    this.reveal(current)

    const start = this.bufferedUntil
    if (start >= 0 && start - current < PREFETCH_MARGIN && !this.prefetching && Date.now() >= this.retryAt) {
      this.prefetch(start)
    }
  }

  private cancel() {
    this.ctrl.abort()
    this.ctrl = new AbortController()
    this.generation++
    this.prefetching = false
  }

  private load(current: number) {
    this.lastSynced = current
    this.cancel()
    const gen = this.generation
    const signal = this.ctrl.signal
    this.buffer = []
    this.bufferedUntil = -1
    const windowEnd = current + FETCH_WINDOW

    void (async () => {
      let comments: ChatComment[] = []
      let ok = true
      try {
        if (current <= 5) {
          // /chat/seek looks backwards from the start point, so it is empty near 0.
          comments = await fetchChatRange(this.vodId, 0, windowEnd, signal)
        } else {
          const [before, after] = await Promise.all([
            fetchChatSeek(this.vodId, current, 35, signal),
            fetchChatRange(this.vodId, current, windowEnd, signal),
          ])
          comments = [...before, ...after]
        }
      } catch {
        ok = false
      }
      if (gen !== this.generation) return
      this.buffer = dedupeSort(comments)
      // On failure restart from the current position so the next tick retries (with backoff).
      this.bufferedUntil = ok ? windowEnd : current
      if (!ok) this.retryAt = Date.now() + RETRY_DELAY_MS
      this.reveal(this.lastSynced)
    })()
  }

  private prefetch(start: number) {
    const end = start + FETCH_WINDOW
    const gen = this.generation
    const signal = this.ctrl.signal
    this.prefetching = true
    fetchChatRange(this.vodId, start, end, signal)
      .then((more) => {
        if (gen !== this.generation) return
        this.buffer = dedupeSort([...this.buffer, ...more])
        this.bufferedUntil = end
      })
      .catch(() => {
        if (gen === this.generation) this.retryAt = Date.now() + RETRY_DELAY_MS
      })
      .finally(() => {
        if (gen === this.generation) this.prefetching = false
      })
  }

  private reveal(current: number) {
    let n = this.buffer.findIndex((c) => c.content_offset_seconds > current)
    if (n < 0) n = this.buffer.length
    if (n > MAX_VISIBLE) {
      this.buffer = this.buffer.slice(n - MAX_VISIBLE)
      n = MAX_VISIBLE
    }
    const visible = this.buffer.slice(0, n)
    const prev = this.shown
    if (visible.length !== prev.length || visible[visible.length - 1]?._id !== prev[prev.length - 1]?._id) {
      this.shown = visible
      this.onMessages(visible)
    }
  }

  dispose() {
    this.cancel()
    this.holding = true
  }
}

function dedupeSort(list: ChatComment[]): ChatComment[] {
  const seen = new Set<string>()
  const out: ChatComment[] = []
  for (const c of list) {
    if (!seen.has(c._id)) {
      seen.add(c._id)
      out.push(c)
    }
  }
  return out.sort((a, b) => a.content_offset_seconds - b.content_offset_seconds)
}

/** Drives a ChatBuffer from a <video> element: ticks while playing, handles seeks and rate changes. */
export function useChat(vodId: string | undefined, videoRef: RefObject<HTMLVideoElement | null>, enabled: boolean, ready: boolean) {
  const [messages, setMessages] = useState<ChatComment[]>([])

  useEffect(() => {
    const video = videoRef.current
    if (!vodId || !enabled || !ready || !video) {
      setMessages([])
      return
    }
    const buf = new ChatBuffer(vodId, setMessages)
    const tick = () => buf.tick(video.currentTime, video.playbackRate)
    const onSeeking = () => buf.hold()
    const onSeeked = () => buf.release(video.currentTime, video.playbackRate)
    video.addEventListener('timeupdate', tick)
    video.addEventListener('seeking', onSeeking)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('playing', tick)
    // timeupdate only fires ~4x/s and is throttled in background tabs; a timer keeps chat smooth.
    const timer = window.setInterval(() => {
      if (!video.paused && !video.seeking) tick()
    }, 250)
    tick()
    return () => {
      window.clearInterval(timer)
      video.removeEventListener('timeupdate', tick)
      video.removeEventListener('seeking', onSeeking)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('playing', tick)
      buf.dispose()
    }
  }, [vodId, videoRef, enabled, ready])

  return messages
}
