import { useRef, useState } from 'react'
import { mediaUrl } from '../api/ganymede'
import { formatDuration } from '../lib/format'

export interface SpriteInfo {
  images: string[]
  interval: number
  width: number
  height: number
  rows: number
  columns: number
}

function SpriteThumb({ sprites, t }: { sprites: SpriteInfo; t: number }) {
  const perSheet = sprites.rows * sprites.columns
  const index = Math.max(0, Math.floor(t / sprites.interval))
  const sheet = Math.min(sprites.images.length - 1, Math.floor(index / perSheet))
  const within = index - sheet * perSheet
  const col = within % sprites.columns
  const row = Math.floor(within / sprites.columns)
  return (
    <div
      className="rounded border border-white/30 bg-black"
      style={{
        width: sprites.width,
        height: sprites.height,
        backgroundImage: `url(${mediaUrl(sprites.images[sheet])})`,
        backgroundPosition: `-${col * sprites.width}px -${row * sprites.height}px`,
        backgroundRepeat: 'no-repeat',
      }}
    />
  )
}

interface Props {
  current: number
  duration: number
  buffered: number
  sprites: SpriteInfo | null
  onSeek: (t: number) => void
  /** Optional chapter starts (seconds, ascending): ticks on the bar and a title in the hover tooltip. */
  chapters?: { start: number; title: string }[]
  /** Silent / idle sections, dimmed on the bar. */
  skips?: { start: number; end: number }[]
}

export function SeekBar({ current, duration, buffered, sprites, onSeek, chapters, skips }: Props) {
  const bar = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<{ t: number; x: number } | null>(null)
  const [drag, setDrag] = useState<number | null>(null)

  const locate = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect()
    const x = Math.min(Math.max(clientX - r.left, 0), r.width)
    return { x, t: r.width ? (x / r.width) * duration : 0 }
  }

  const shown = drag ?? current
  const pct = duration > 0 ? (shown / duration) * 100 : 0
  const bufPct = duration > 0 ? (buffered / duration) * 100 : 0
  const chapterAt = hover && chapters ? [...chapters].reverse().find((c) => c.start <= hover.t) : undefined
  const thumbW = sprites?.width ?? 0
  const barW = bar.current?.clientWidth ?? 0

  return (
    <div
      ref={bar}
      role="slider"
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(shown)}
      className="group relative flex h-5 cursor-pointer touch-none items-center"
      onPointerDown={(e) => {
        if (duration <= 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const l = locate(e.clientX)
        setDrag(l.t)
        setHover(l)
      }}
      onPointerMove={(e) => {
        if (duration <= 0) return
        const l = locate(e.clientX)
        setHover(l)
        if (drag !== null) setDrag(l.t)
      }}
      onPointerUp={(e) => {
        if (drag === null) return
        const l = locate(e.clientX)
        setDrag(null)
        if (e.pointerType === 'touch') setHover(null)
        onSeek(l.t)
      }}
      onPointerCancel={() => setDrag(null)}
      onPointerLeave={() => drag === null && setHover(null)}
    >
      <div className="relative h-1 w-full rounded-full bg-white/25 transition-all group-hover:h-1.5">
        <div className="absolute inset-y-0 left-0 rounded-full bg-white/35" style={{ width: `${bufPct}%` }} />
        <div className="absolute inset-y-0 left-0 rounded-full bg-accent-strong" style={{ width: `${pct}%` }} />
        {duration > 0 &&
          skips?.map((s) => (
            <div
              key={s.start}
              className="absolute inset-y-0 bg-black/55"
              style={{ left: `${(s.start / duration) * 100}%`, width: `${((Math.min(s.end, duration) - s.start) / duration) * 100}%` }}
            />
          ))}
        {duration > 0 &&
          chapters?.map((c, i) =>
            c.start > 0 && c.start < duration ? (
              <div key={i} className="absolute inset-y-0 w-0.5 bg-black/70" style={{ left: `${(c.start / duration) * 100}%` }} />
            ) : null,
          )}
        <div
          className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent-strong opacity-0 group-hover:opacity-100"
          style={{ left: `${pct}%`, opacity: drag !== null ? 1 : undefined }}
        />
      </div>
      {hover && duration > 0 && (
        <div
          className="pointer-events-none absolute bottom-6 flex -translate-x-1/2 flex-col items-center gap-1"
          style={{ left: Math.min(Math.max(hover.x, thumbW / 2), Math.max(barW - thumbW / 2, thumbW / 2)) }}
        >
          {sprites && sprites.images.length > 0 && <SpriteThumb sprites={sprites} t={hover.t} />}
          {chapterAt && <span className="max-w-60 truncate rounded bg-black/80 px-1.5 py-0.5 text-xs">{chapterAt.title}</span>}
          <span className="rounded bg-black/80 px-1.5 py-0.5 text-xs tabular-nums">{formatDuration(hover.t)}</span>
        </div>
      )}
    </div>
  )
}
