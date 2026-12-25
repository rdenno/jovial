import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown } from 'lucide-react'
import { clsx } from 'clsx'
import type { ChatComment } from '../api/types'
import { buildParts, readableColor, type Catalog } from '../lib/emotes'
import { ChatResizeHandle } from './ChatResizeHandle'

const ChatLine = memo(function ChatLine({ c, catalog }: { c: ChatComment; catalog: Catalog }) {
  const parts = useMemo(() => buildParts(c.message, catalog), [c.message, catalog])
  const name = c.commenter.display_name || c.commenter.name || 'Anonymous'
  const color = readableColor(c.message.user_color, name)
  return (
    <div className="jv-chat-text break-words px-3 py-[2px] leading-[1.45]">
      {c.message.user_badges?.map((b, i) => {
        const url = catalog.badges.get(`${b._id}/${b.version}`)
        return url ? <img key={i} src={url} alt={b._id} title={b._id} className="mr-1 inline-block h-[1.15em] align-text-bottom" /> : null
      })}
      <span className="font-semibold" style={{ color }}>
        {name}
      </span>
      <span className="text-white/70">: </span>
      <span style={c.message.is_action ? { color } : undefined}>
        {parts.map((p, i) =>
          p.kind === 'text' ? (
            <span key={i}>{p.text}</span>
          ) : (
            <img key={i} src={p.url} alt={p.name} title={p.name} loading="lazy" className="mx-[1px] inline-block h-[1.9em] align-middle" />
          ),
        )}
      </span>
    </div>
  )
})

interface Props {
  messages: ChatComment[]
  catalog: Catalog
  fontPx: number
  variant: 'side' | 'overlay'
  opacity: number
  /** Set to let the edge facing the video be dragged. */
  resize?: { side: 'left' | 'right'; widthPct: number; minPx: number; onWidth: (pct: number) => void }
  className?: string
  style?: React.CSSProperties
}

export function ChatPanel({ messages, catalog, fontPx, variant, opacity, resize, className, style }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const [stuck, setStuck] = useState(true)
  const overlay = variant === 'overlay'

  useLayoutEffect(() => {
    const el = scroller.current
    if (el && (stuck || overlay)) el.scrollTop = el.scrollHeight
  }, [messages, stuck, overlay, fontPx])

  return (
    <div
      className={clsx('flex min-h-0 flex-col', overlay ? 'pointer-events-none absolute' : 'relative border-line bg-surface', className)}
      style={{ ...style, ...(overlay ? { background: `rgba(0,0,0,${opacity})` } : null), fontSize: fontPx }}
    >
      {resize && <ChatResizeHandle {...resize} scrolls={!overlay} />}
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          setStuck(el.scrollHeight - el.scrollTop - el.clientHeight < 40)
        }}
        className={clsx('flex min-h-0 flex-1 flex-col py-2', overlay ? 'justify-end overflow-hidden' : 'overflow-y-auto')}
      >
        {messages.length === 0 && !overlay && <p className="m-auto px-4 text-center text-sm text-muted">Chat appears as the video plays.</p>}
        <div className="mt-auto">
          {messages.map((c) => (
            <ChatLine key={c._id} c={c} catalog={catalog} />
          ))}
        </div>
      </div>
      {!overlay && !stuck && (
        <button
          onClick={() => setStuck(true)}
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-semibold text-bg shadow-lg"
        >
          <ArrowDown className="size-3.5" /> Latest
        </button>
      )}
    </div>
  )
}
