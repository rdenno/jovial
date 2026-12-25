import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { ArrowLeft, Headphones, Loader2, TriangleAlert, X } from 'lucide-react'
import { clsx } from 'clsx'
import { hlsVideoUrl, proxiedVideoUrl, thumbnailUrl, videoUrl, type Quality } from '../api/ganymede'
import { useCapabilities, useVod } from '../api/hooks'
import { useSkips } from '../api/skips'
import { vodKey } from '../api/sync'
import { ChatPanel } from '../components/ChatPanel'
import { PlayerControls } from '../components/PlayerControls'
import type { SpriteInfo } from '../components/SeekBar'
import { SkipPrompt } from '../components/SkipPrompt'
import { SyncIndicator } from '../components/SyncIndicator'
import { VodMenu } from '../components/VodMenu'
import { useChat } from '../lib/chat'
import { useEmotes } from '../lib/emotes'
import { formatDate, formatDuration } from '../lib/format'
import { attachFragmentedMp4 } from '../lib/fmp4Mse'
import { attachHls } from '../lib/hlsPlayer'
import { useProgressSync } from '../lib/progress'
import { CHAT_DEFAULTS, PLAYER_DEFAULTS, loadJson, saveJson, usePersistedState, type ChatSettings, type PlayerPrefs } from '../lib/storage'

const CHAT_KEY = 'jovial.chat'
const PLAYER_KEY = 'jovial.player'
const IDLE_MS = 3000

function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const on = () => setMatches(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return matches
}

type FsVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void }

/** "720p60" -> "Native (720p60)"; Ganymede's "best"/"source" or nothing -> "Native". */
function sourceQualityLabel(resolution: string | undefined | null): string {
  const m = /^(\d{3,4}p\d*)/i.exec(resolution ?? '')
  return m ? `Native (${m[1]})` : 'Native'
}

export default function PlayerScreen() {
  const { vodId } = useParams<{ vodId: string }>()
  const navigate = useNavigate()
  const [search] = useSearchParams()
  const tParam = search.get('t')
  const startAt = useMemo(() => {
    if (tParam === null) return null
    const n = Number(tParam)
    return Number.isFinite(n) && n >= 0 ? n : null
  }, [tParam])

  const vodQuery = useVod(vodId)
  const vod = vodQuery.data
  // Prefer jovial-server's /media/ route (fixed MP4 duration header); fall back once to Ganymede's own URL.
  const primarySrc = vod ? proxiedVideoUrl(vod) : ''
  const originalSrc = vod ? videoUrl(vod) : ''
  const [useFallback, setUseFallback] = useState(false)
  useEffect(() => setUseFallback(false), [vodId])
  const src = useFallback || !primarySrc ? originalSrc : primarySrc
  const ready = !!vod && !!src
  const skips = useSkips(vodId && vodKey(vodId))

  // Quality: the original file ("native", the default for every video) or a lower-quality HLS
  // transcode from jovial-server. Switching keeps the position and play/pause state.
  const caps = useCapabilities()
  const [quality, setQuality] = useState<Quality>('source')
  useEffect(() => setQuality('source'), [vodId])
  const availableQualities = useMemo(
    () => (vod ? (['360p', 'audio'] as const).filter((q) => caps.qualities.includes(q) && hlsVideoUrl(vod, q)) : []),
    [vod, caps.qualities],
  )
  const hlsSrc = vod && quality !== 'source' ? hlsVideoUrl(vod, quality) : ''
  const pendingRestore = useRef<{ time: number; play: boolean } | null>(null)

  const videoRef = useRef<HTMLVideoElement>(null)
  const containerRef = useRef<HTMLElement>(null)
  const [chat, patchChat] = usePersistedState<ChatSettings>(CHAT_KEY, CHAT_DEFAULTS)
  const stacked = useMediaQuery('(max-width: 767px) and (orientation: portrait)')

  const catalog = useEmotes(vod)
  const messages = useChat(vodId, videoRef, chat.mode !== 'hidden', ready)
  const sync = useProgressSync({ vodId: vodId ?? '', videoRef, durationSec: vod?.duration ?? 0, ready, startAt })

  const [paused, setPaused] = useState(true)
  const [idle, setIdle] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [videoError, setVideoError] = useState<string | null>(null)
  const idleTimer = useRef<number | undefined>(undefined)

  useEffect(() => {
    document.title = vod ? `${vod.title} · Jovial` : 'Jovial'
    return () => {
      document.title = 'Jovial'
    }
  }, [vod])

  // Feed the <video> from the /media/ URL through MSE (sidx-driven, instant seeks); the original
  // Ganymede URL, or any browser/file MSE can't handle, plays natively. Errors before metadata on
  // /media/ fall back once to the original URL (see handleFail).
  const handleFail = useCallback(
    (message?: string) => {
      const v = videoRef.current
      if (quality !== 'source') {
        setVideoError(message || v?.error?.message || 'This quality could not be played.')
        return
      }
      if (v && !useFallback && primarySrc && originalSrc && src === primarySrc && v.readyState < 1) {
        setUseFallback(true)
        return
      }
      setVideoError(message || v?.error?.message || 'This video could not be played.')
    },
    [useFallback, primarySrc, originalSrc, src, quality],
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
      : attachFragmentedMp4(v, src, {
          forceNative: src !== primarySrc,
          // Session expiry is surfaced app-wide by markSessionExpired(); don't also retry on another URL.
          onError: (e) => (e.name === 'SessionExpiredError' ? setVideoError('Session expired.') : handleFailRef.current(e.message)),
        })
    return () => {
      v.removeEventListener('loadedmetadata', onMeta)
      handle.destroy()
    }
  }, [ready, src, primarySrc, hlsSrc])

  const changeQuality = useCallback((q: Quality) => {
    const v = videoRef.current
    if (v && v.readyState >= 1) pendingRestore.current = { time: v.currentTime, play: !v.paused }
    setQuality(q)
  }, [])

  // Volume is remembered across videos and devices' sessions (localStorage).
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

  // Fullscreen applies to the whole container so chat stays visible.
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

  const setChatWidth = useCallback((widthPct: number) => patchChat({ widthPct }), [patchChat])

  const cycleChat = useCallback(() => {
    patchChat({ mode: chat.mode === 'side' ? 'overlay' : chat.mode === 'overlay' ? 'hidden' : 'side' })
  }, [chat.mode, patchChat])

  // Keyboard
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
        case 'c':
        case 'C':
          cycleChat()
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
      // Stop a focused button from also "clicking" on Space release.
      if (e.key === ' ' && (e.target as HTMLElement | null)?.tagName === 'BUTTON') e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toggleFullscreen, cycleChat])

  const wake = () => {
    setIdle(false)
    window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS)
  }
  useEffect(() => () => window.clearTimeout(idleTimer.current), [])

  const lastPointer = useRef<string>('mouse')
  const controlsVisible = !idle || paused || menuOpen

  const sprites = useMemo<SpriteInfo | null>(() => {
    if (!vod?.sprite_thumbnails_enabled || !vod.sprite_thumbnails_images?.length) return null
    const { sprite_thumbnails_interval: interval, sprite_thumbnails_width: width, sprite_thumbnails_height: height } = vod
    const rows = vod.sprite_thumbnails_rows
    const columns = vod.sprite_thumbnails_columns
    if (!interval || !width || !height || !rows || !columns) return null
    return { images: vod.sprite_thumbnails_images, interval, width, height, rows, columns }
  }, [vod])

  if (vodQuery.isPending) {
    return (
      <div className="grid place-items-center py-32">
        <Loader2 className="size-6 animate-spin text-accent" />
      </div>
    )
  }
  if (vodQuery.isError || !vod) {
    return (
      <div className="mx-auto max-w-md py-24 text-center">
        <TriangleAlert className="mx-auto mb-2 size-6 text-red-400" />
        <p className="text-sm text-muted">Could not load this video.</p>
        <Link to="/" className="mt-3 inline-block text-accent underline">
          Back to the library
        </Link>
      </div>
    )
  }

  const channel = vod.edges?.channel
  const chatSide = chat.mode === 'side'

  return (
    <div className="mx-auto max-w-[2000px] px-0 sm:px-3 sm:py-3">
      <section
        ref={containerRef}
        className={clsx(
          'relative flex overflow-hidden bg-black text-white sm:rounded-xl',
          stacked ? 'flex-col' : chat.side === 'left' ? 'flex-row-reverse' : 'flex-row',
          isFullscreen ? 'h-dvh w-screen rounded-none' : stacked ? '' : 'h-[calc(100dvh-8.5rem)] min-h-[320px]',
          idle && !paused && 'cursor-none',
        )}
        onPointerMove={wake}
        onPointerDown={(e) => {
          lastPointer.current = e.pointerType
          wake()
        }}
      >
        <div className={clsx('relative min-w-0 flex-1 bg-black', stacked && 'aspect-video flex-none')}>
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

          {chat.mode === 'overlay' && (
            <ChatPanel
              variant="overlay"
              messages={messages}
              catalog={catalog}
              fontPx={chat.fontPx}
              opacity={chat.opacity}
              className={clsx('bottom-14 top-0 z-10', chat.side === 'left' ? 'left-0' : 'right-0')}
              resize={{ side: chat.side, widthPct: chat.widthPct, minPx: 200, onWidth: setChatWidth }}
              style={{ width: `${chat.widthPct}%`, minWidth: 200 }}
            />
          )}

          {quality === 'audio' && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center overflow-hidden">
              {thumbnailUrl(vod) && <img src={thumbnailUrl(vod)} alt="" className="absolute inset-0 size-full object-cover opacity-25 blur-sm" />}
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
            fallbackDuration={vod.duration}
            sprites={sprites}
            skips={skips}
            chat={chat}
            onChat={patchChat}
            isFullscreen={isFullscreen}
            onToggleFullscreen={toggleFullscreen}
            visible={controlsVisible}
            onMenuOpen={setMenuOpen}
            quality={quality}
            sourceLabel={sourceQualityLabel(vod.resolution)}
            availableQualities={availableQualities}
            onQuality={changeQuality}
          />
        </div>

        {chatSide && (
          <ChatPanel
            variant="side"
            messages={messages}
            catalog={catalog}
            fontPx={chat.fontPx}
            opacity={chat.opacity}
            className={clsx(
              stacked ? 'h-[45dvh] w-full border-t' : chat.side === 'left' ? 'border-r' : 'border-l',
              stacked && isFullscreen && 'h-auto flex-1',
            )}
            resize={stacked ? undefined : { side: chat.side, widthPct: chat.widthPct, minPx: 240, onWidth: setChatWidth }}
            style={stacked ? undefined : { width: `${chat.widthPct}%`, minWidth: 240, flex: 'none' }}
          />
        )}
      </section>

      <div className="px-3 py-4 sm:px-1">
        <div className="flex items-start gap-3">
          <Link to="/" aria-label="Back to library" className="mt-0.5 rounded-lg p-1.5 text-muted hover:bg-surface hover:text-white">
            <ArrowLeft className="size-5" />
          </Link>
          <div className="min-w-0 flex-1">
            <h1 className="text-lg font-semibold leading-snug">{vod.title}</h1>
            <p className="mt-1 text-sm text-muted">
              <span className="text-accent">{channel?.display_name}</span>
              {' · '}
              {formatDate(vod.streamed_at ?? vod.created_at)}
              {vod.duration > 0 && <> · {formatDuration(vod.duration)}</>}
              {vod.resolution && <> · {vod.resolution}</>}
            </p>
          </div>
          <SyncIndicator status={sync.status} />
          <VodMenu vod={vod} mode="delete-only" onDeleted={() => navigate('/')} className="shrink-0" />
        </div>
      </div>
    </div>
  )
}
