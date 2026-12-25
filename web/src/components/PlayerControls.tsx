import { useEffect, useState, type RefObject } from 'react'
import {
  ArrowLeftRight,
  Maximize,
  Minimize,
  MessageSquare,
  MessageSquareOff,
  PanelRight,
  Pause,
  Play,
  Volume1,
  Volume2,
  VolumeX,
  Gauge,
  SlidersHorizontal,
  Settings2,
} from 'lucide-react'
import { clsx } from 'clsx'
import type { Quality } from '../api/ganymede'
import { formatDuration } from '../lib/format'
import { CHAT_WIDTH_MAX, CHAT_WIDTH_MIN, type ChatSettings } from '../lib/storage'
import type { SkipSegment } from '../api/skips'
import { SeekBar, type SpriteInfo } from './SeekBar'

interface VideoState {
  paused: boolean
  current: number
  duration: number
  buffered: number
  volume: number
  muted: boolean
  rate: number
}

function readState(v: HTMLVideoElement): VideoState {
  let buffered = 0
  for (let i = 0; i < v.buffered.length; i++) {
    if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= buffered) buffered = v.buffered.end(i)
  }
  return {
    paused: v.paused,
    current: v.currentTime,
    duration: Number.isFinite(v.duration) ? v.duration : 0,
    buffered,
    volume: v.volume,
    muted: v.muted,
    rate: v.playbackRate,
  }
}

const EVENTS = ['timeupdate', 'durationchange', 'loadedmetadata', 'play', 'pause', 'progress', 'volumechange', 'ratechange', 'seeked', 'seeking']
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3]
const QUALITY_OPTIONS: readonly Quality[] = ['source', '360p', 'audio']

interface Props {
  videoRef: RefObject<HTMLVideoElement | null>
  ready: boolean
  fallbackDuration: number
  sprites: SpriteInfo | null
  chat: ChatSettings
  onChat: (p: Partial<ChatSettings>) => void
  isFullscreen: boolean
  onToggleFullscreen: () => void
  visible: boolean
  onMenuOpen: (open: boolean) => void
  quality: Quality
  /** Label of the original file's quality, e.g. "720p60". */
  sourceLabel: string
  /** Lower qualities the server can make right now. */
  availableQualities: readonly Quality[]
  onQuality: (q: Quality) => void
  /** YouTube player: no chat buttons. */
  hideChat?: boolean
  chapters?: { start: number; title: string }[]
  skips?: SkipSegment[]
}

type Menu = null | 'speed' | 'chat' | 'quality'

const btn = 'grid size-9 shrink-0 place-items-center rounded-lg text-white/90 hover:bg-white/15 hover:text-white'

export function PlayerControls({
  videoRef,
  ready,
  fallbackDuration,
  sprites,
  chat,
  onChat,
  isFullscreen,
  onToggleFullscreen,
  visible,
  onMenuOpen,
  quality,
  sourceLabel,
  availableQualities,
  onQuality,
  hideChat,
  chapters,
  skips,
}: Props) {
  const [s, setS] = useState<VideoState>({ paused: true, current: 0, duration: 0, buffered: 0, volume: 1, muted: false, rate: 1 })
  const [menu, setMenuState] = useState<Menu>(null)
  const setMenu = (m: Menu) => {
    setMenuState(m)
    onMenuOpen(m !== null)
  }

  useEffect(() => {
    const v = videoRef.current
    if (!v || !ready) return
    const sync = () => setS(readState(v))
    sync()
    EVENTS.forEach((e) => v.addEventListener(e, sync))
    return () => EVENTS.forEach((e) => v.removeEventListener(e, sync))
  }, [videoRef, ready])

  const v = () => videoRef.current
  // Never let a growing/short element duration (Firefox on unpatched MP4s) shrink the known VOD length.
  const duration = Math.max(s.duration, fallbackDuration)
  const VolIcon = s.muted || s.volume === 0 ? VolumeX : s.volume < 0.5 ? Volume1 : Volume2
  const ChatIcon = chat.mode === 'hidden' ? MessageSquareOff : chat.mode === 'overlay' ? MessageSquare : PanelRight

  return (
    <div
      className={clsx(
        'absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/85 via-black/50 to-transparent px-3 pb-2 pt-10 transition-opacity',
        visible ? 'opacity-100' : 'pointer-events-none opacity-0',
      )}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <SeekBar
        current={s.current}
        duration={duration}
        buffered={s.buffered}
        sprites={sprites}
        chapters={chapters}
        skips={skips}
        onSeek={(t) => {
          const el = v()
          if (el) el.currentTime = t
        }}
      />
      <div className="mt-1 flex items-center gap-1">
        <button className={btn} aria-label={s.paused ? 'Play' : 'Pause'} onClick={() => (v()?.paused ? void v()?.play() : v()?.pause())}>
          {s.paused ? <Play className="size-5 fill-current" /> : <Pause className="size-5 fill-current" />}
        </button>
        <div className="group/vol flex items-center">
          <button
            className={btn}
            aria-label={s.muted ? 'Unmute' : 'Mute'}
            onClick={() => {
              const el = v()
              if (el) el.muted = !el.muted
            }}
          >
            <VolIcon className="size-5" />
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            aria-label="Volume"
            value={s.muted ? 0 : s.volume}
            onChange={(e) => {
              const el = v()
              if (!el) return
              el.volume = Number(e.target.value)
              el.muted = el.volume === 0
            }}
            className="jv-range hidden w-20 sm:block"
          />
        </div>
        <span className="ml-2 select-none whitespace-nowrap text-xs tabular-nums text-white/90">
          {formatDuration(s.current)} / {formatDuration(duration)}
        </span>
        <div className="flex-1" />

        <div className="relative">
          <button data-popover-toggle className={clsx(btn, 'w-auto gap-1 px-2 text-xs font-medium')} aria-label="Playback speed" onClick={() => setMenu(menu === 'speed' ? null : 'speed')}>
            <Gauge className="size-4" />
            {s.rate}x
          </button>
          {menu === 'speed' && (
            <Popover onClose={() => setMenu(null)}>
              {RATES.map((r) => (
                <button
                  key={r}
                  onClick={() => {
                    const el = v()
                    if (el) el.playbackRate = r
                    setMenu(null)
                  }}
                  className={clsx('block w-full rounded px-3 py-1.5 text-left text-sm hover:bg-white/10', r === s.rate && 'text-accent')}
                >
                  {r}x
                </button>
              ))}
            </Popover>
          )}
        </div>

        <div className="relative">
          <button
            data-popover-toggle
            className={clsx(btn, 'w-auto gap-1 px-2 text-xs font-medium')}
            aria-label="Quality"
            title="Quality"
            onClick={() => setMenu(menu === 'quality' ? null : 'quality')}
          >
            <Settings2 className="size-4" />
            {quality === 'source' ? sourceLabel.split(' ')[0] : quality === 'audio' ? 'Audio' : quality}
          </button>
          {menu === 'quality' && (
            <Popover onClose={() => setMenu(null)} wide>
              <div className="px-3 pb-1 pt-1.5 text-xs uppercase tracking-wider text-white/60">Quality</div>
              {QUALITY_OPTIONS.map((q) => {
                const enabled = q === 'source' || availableQualities.includes(q)
                return (
                  <button
                    key={q}
                    disabled={!enabled}
                    onClick={() => {
                      if (q !== quality) onQuality(q)
                      setMenu(null)
                    }}
                    className={clsx(
                      'block w-full rounded px-3 py-1.5 text-left text-sm',
                      enabled ? 'hover:bg-white/10' : 'cursor-not-allowed text-white/35',
                      q === quality && 'text-accent',
                    )}
                  >
                    {q === 'source' ? sourceLabel : q === 'audio' ? 'Audio only' : q}
                  </button>
                )
              })}
              {availableQualities.length === 0 && (
                <p className="px-3 pb-1.5 pt-1 text-xs text-white/50">Lower qualities need jovial-server with transcoding on.</p>
              )}
            </Popover>
          )}
        </div>

        {!hideChat && (
        <>
        <button
          className={btn}
          aria-label="Cycle chat mode (c)"
          title={`Chat: ${chat.mode} (c)`}
          onClick={() => onChat({ mode: chat.mode === 'side' ? 'overlay' : chat.mode === 'overlay' ? 'hidden' : 'side' })}
        >
          <ChatIcon className="size-5" />
        </button>
        <div className="relative">
          <button data-popover-toggle className={btn} aria-label="Chat settings" onClick={() => setMenu(menu === 'chat' ? null : 'chat')}>
            <SlidersHorizontal className="size-5" />
          </button>
          {menu === 'chat' && (
            <Popover onClose={() => setMenu(null)} wide>
              <div className="space-y-3 p-2 text-sm">
                <div>
                  <div className="mb-1 text-xs uppercase tracking-wider text-white/60">Chat</div>
                  <div className="grid grid-cols-3 gap-1">
                    {(['side', 'overlay', 'hidden'] as const).map((m) => (
                      <button
                        key={m}
                        onClick={() => onChat({ mode: m })}
                        className={clsx('rounded px-2 py-1 capitalize', chat.mode === m ? 'bg-accent text-bg font-semibold' : 'bg-white/10 hover:bg-white/20')}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  onClick={() => onChat({ side: chat.side === 'right' ? 'left' : 'right' })}
                  className="flex w-full items-center justify-between rounded bg-white/10 px-2 py-1.5 hover:bg-white/20"
                >
                  <span>Chat on the {chat.side}</span>
                  <ArrowLeftRight className="size-4" />
                </button>
                <Slider label="Width" value={Math.round(chat.widthPct)} min={CHAT_WIDTH_MIN} max={CHAT_WIDTH_MAX} step={1} fmt={(n) => `${n}%`} onChange={(n) => onChat({ widthPct: n })} />
                <Slider label="Font size" value={chat.fontPx} min={10} max={24} step={1} fmt={(n) => `${n}px`} onChange={(n) => onChat({ fontPx: n })} />
                <Slider
                  label="Overlay opacity"
                  value={chat.opacity}
                  min={0.1}
                  max={0.9}
                  step={0.05}
                  fmt={(n) => `${Math.round(n * 100)}%`}
                  onChange={(n) => onChat({ opacity: n })}
                />
              </div>
            </Popover>
          )}
        </div>
        </>
        )}
        <button className={btn} aria-label={isFullscreen ? 'Exit fullscreen (f)' : 'Fullscreen (f)'} onClick={onToggleFullscreen}>
          {isFullscreen ? <Minimize className="size-5" /> : <Maximize className="size-5" />}
        </button>
      </div>
    </div>
  )
}

function Slider(props: { label: string; value: number; min: number; max: number; step: number; fmt: (n: number) => string; onChange: (n: number) => void }) {
  return (
    <label className="block">
      <div className="mb-1 flex justify-between text-xs text-white/70">
        <span>{props.label}</span>
        <span className="tabular-nums">{props.fmt(props.value)}</span>
      </div>
      <input
        type="range"
        className="jv-range w-full"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
    </label>
  )
}

function Popover({ children, onClose, wide }: { children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element).closest('[data-popover],[data-popover-toggle]')) onClose()
    }
    // Defer so the click that opened the menu doesn't immediately close it.
    const t = window.setTimeout(() => document.addEventListener('pointerdown', onDown), 0)
    return () => {
      window.clearTimeout(t)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [onClose])
  return (
    <div
      data-popover
      className={clsx(
        'absolute bottom-11 right-0 z-30 rounded-xl border border-white/15 bg-black/90 p-1 shadow-2xl backdrop-blur',
        wide ? 'w-64' : 'w-24',
      )}
    >
      {children}
    </div>
  )
}
