import { useEffect, useState, type RefObject } from 'react'
import { SkipForward, X } from 'lucide-react'
import { clsx } from 'clsx'
import type { SkipSegment } from '../api/skips'
import { formatDuration } from '../lib/format'

/** The prompt stays this long after a section starts, then only shows along with the controls. */
const SHOW_MS = 12_000
/** Not worth offering for the last few seconds of a section. */
const MIN_LEFT_SEC = 4

interface Props {
  videoRef: RefObject<HTMLVideoElement | null>
  ready: boolean
  segments: SkipSegment[]
  controlsVisible: boolean
}

/** "Skip silence" button, shown while playback is inside a skippable section. S skips too. */
export function SkipPrompt({ videoRef, ready, segments, controlsVisible }: Props) {
  const [segment, setSegment] = useState<SkipSegment | null>(null)
  const [dismissed, setDismissed] = useState<SkipSegment | null>(null)
  const [fresh, setFresh] = useState(false)

  useEffect(() => {
    const v = videoRef.current
    if (!v || !ready) return
    const update = () => setSegment(segments.find((s) => v.currentTime >= s.start && v.currentTime < s.end - MIN_LEFT_SEC) ?? null)
    update()
    v.addEventListener('timeupdate', update)
    v.addEventListener('seeked', update)
    return () => {
      v.removeEventListener('timeupdate', update)
      v.removeEventListener('seeked', update)
    }
  }, [videoRef, ready, segments])

  useEffect(() => {
    // Leaving a section forgets that it was dismissed, so seeking back offers it again
    if (!segment) return setDismissed(null)
    setFresh(true)
    const t = window.setTimeout(() => setFresh(false), SHOW_MS)
    return () => window.clearTimeout(t)
  }, [segment])

  useEffect(() => {
    if (!segment) return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (e.ctrlKey || e.metaKey || e.altKey || (e.key !== 's' && e.key !== 'S')) return
      if (videoRef.current) videoRef.current.currentTime = segment.end
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [segment, videoRef])

  if (!segment || dismissed === segment) return null
  const show = fresh || controlsVisible
  return (
    <div
      className={clsx(
        'absolute bottom-20 right-3 z-30 flex items-center rounded-lg bg-black/80 text-sm text-white backdrop-blur transition-opacity',
        show ? 'opacity-100' : 'pointer-events-none opacity-0',
      )}
    >
      <button
        title="Skip (S)"
        onClick={() => {
          if (videoRef.current) videoRef.current.currentTime = segment.end
        }}
        className="flex items-center gap-2 rounded-l-lg py-2 pl-3 pr-2 font-semibold hover:bg-white/15"
      >
        <SkipForward className="size-4 text-accent" />
        {segment.kind === 'silence' ? 'Skip silence' : 'Skip idle part'}
        <span className="font-normal tabular-nums text-white/60">to {formatDuration(segment.end)}</span>
      </button>
      <button aria-label="Dismiss" onClick={() => setDismissed(segment)} className="rounded-r-lg p-2 text-white/60 hover:bg-white/15 hover:text-white">
        <X className="size-4" />
      </button>
    </div>
  )
}
