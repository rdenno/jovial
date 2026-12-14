import { SessionExpiredError } from '../api/http'
import { markSessionExpired } from './session'

/**
 * Plays an HLS playlist (jovial-server's 360p / audio-only transcodes) in a <video>. Safari plays
 * HLS natively; elsewhere hls.js is loaded on demand, so the main bundle doesn't carry it.
 */
export interface HlsHandle {
  destroy(): void
}

export function attachHls(
  video: HTMLVideoElement,
  url: string,
  opts: { onError?: (err: Error) => void; /** seconds; loads that segment first instead of 0 */ startAt?: number } = {},
): HlsHandle {
  let destroyed = false
  let hls: { destroy(): void } | null = null

  const native = () => {
    video.src = url
  }

  void (async () => {
    // Prefer hls.js where MSE exists (Chrome, Firefox, Edge, newer Safari); native HLS only as a fallback.
    const { default: Hls } = await import('hls.js/light')
    if (destroyed) return
    if (!Hls.isSupported()) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) native()
      else opts.onError?.(new Error('This browser cannot play the lower qualities.'))
      return
    }
    const h = new Hls({
      // Segments are made on demand on the server: allow time for ffmpeg to start after a seek
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 60_000,
          maxLoadTimeMs: 120_000,
          timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
          errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
        },
      },
      startPosition: opts.startAt ?? -1,
      maxBufferLength: 60,
      backBufferLength: 90,
    })
    hls = h
    h.on(Hls.Events.ERROR, (_e, data) => {
      const status = (data.response as { code?: number } | undefined)?.code
      if (status === 401) {
        markSessionExpired()
        h.destroy()
        opts.onError?.(new SessionExpiredError())
        return
      }
      if (!data.fatal) return
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        h.recoverMediaError()
        return
      }
      h.destroy()
      opts.onError?.(new Error(status ? `The server could not make this quality (HTTP ${status}).` : 'This quality could not be played.'))
    })
    h.loadSource(url)
    h.attachMedia(video)
  })().catch((e: unknown) => {
    if (!destroyed) opts.onError?.(e instanceof Error ? e : new Error(String(e)))
  })

  return {
    destroy() {
      if (destroyed) return
      destroyed = true
      hls?.destroy()
      video.removeAttribute('src')
      video.load()
    },
  }
}
