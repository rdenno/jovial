import { useRef, useState } from 'react'
import { clsx } from 'clsx'
import { CHAT_DEFAULTS, CHAT_WIDTH_MAX, CHAT_WIDTH_MIN } from '../lib/storage'

interface Props {
  /** Side of the player the chat is on; the handle sits on its other edge. */
  side: 'left' | 'right'
  widthPct: number
  /** The panel's CSS min-width: dragging stops there instead of storing a width that has no effect. */
  minPx: number
  onWidth: (pct: number) => void
  /** The panel scrolls: keep the handle clear of its scrollbar. */
  scrolls: boolean
}

/** Draggable edge of the chat panel. Its parent must be the panel, whose parent is what widthPct is a percentage of. */
export function ChatResizeHandle({ side, widthPct, minPx, onWidth, scrolls }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  // Distance from the pointer to the panel's edge when the drag started, so the edge doesn't jump
  const grab = useRef(0)
  const [dragging, setDragging] = useState(false)

  const apply = (px: number, total: number) => {
    if (total <= 0) return
    const min = Math.max(CHAT_WIDTH_MIN, (minPx / total) * 100)
    onWidth(Math.round(Math.max(min, Math.min(CHAT_WIDTH_MAX, (px / total) * 100)) * 10) / 10)
  }
  const measure = () => {
    const panel = ref.current?.parentElement
    const box = panel?.parentElement?.getBoundingClientRect()
    return panel && box ? { width: panel.getBoundingClientRect().width, box } : null
  }
  const pointerWidth = (x: number, box: DOMRect) => (side === 'right' ? box.right - x : x - box.left)

  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation="vertical"
      aria-label="Chat width"
      aria-valuenow={Math.round(widthPct)}
      aria-valuemin={CHAT_WIDTH_MIN}
      aria-valuemax={CHAT_WIDTH_MAX}
      tabIndex={0}
      title="Drag to resize chat (double-click to reset)"
      className={clsx(
        'group pointer-events-auto absolute inset-y-0 z-20 cursor-col-resize touch-none select-none outline-none',
        scrolls ? 'w-3' : 'w-4',
        side === 'right' ? (scrolls ? '-left-2.5' : '-left-2') : scrolls ? '-right-2.5' : '-right-2',
      )}
      onPointerDown={(e) => {
        const m = measure()
        if (e.button !== 0 || !m) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        grab.current = m.width - pointerWidth(e.clientX, m.box)
        setDragging(true)
      }}
      onPointerMove={(e) => {
        const m = dragging ? measure() : null
        if (m) apply(pointerWidth(e.clientX, m.box) + grab.current, m.box.width)
      }}
      onLostPointerCapture={() => setDragging(false)}
      onDoubleClick={(e) => {
        e.stopPropagation()
        onWidth(CHAT_DEFAULTS.widthPct)
      }}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        const m = measure()
        if (!m) return
        // The player would seek on these keys
        e.preventDefault()
        e.stopPropagation()
        const wider = (e.key === 'ArrowLeft') === (side === 'right')
        apply(m.width + (wider ? 1 : -1) * m.box.width * 0.02, m.box.width)
      }}
    >
      <div
        className={clsx(
          'absolute inset-y-0 w-0.5 transition-colors group-hover:bg-accent group-focus-visible:bg-accent',
          side === 'right' ? (scrolls ? 'right-0.5' : 'right-2') : scrolls ? 'left-0.5' : 'left-2',
          dragging && 'bg-accent',
        )}
      />
    </div>
  )
}
