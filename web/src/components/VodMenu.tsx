import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Eye, EyeOff, Loader2, MoreVertical, Trash2 } from 'lucide-react'
import { clsx } from 'clsx'
import { useCapabilities, useDeleteVod, useDeleteYoutube, useSetWatched, useSetYoutubeWatched } from '../api/hooks'
import { deleteErrorMessage } from '../api/sync'
import type { ProgressItem, Vod } from '../api/types'
import { deleteYoutubeErrorMessage, type YoutubeVideo } from '../api/youtube'

interface Props {
  vod: Vod
  progress?: ProgressItem
  /** "full": watched toggle + delete. "delete-only": just delete (hidden entirely if the server can't delete). */
  mode?: 'full' | 'delete-only'
  /** Called after the server confirmed the deletion. */
  onDeleted?: () => void
  className?: string
}

interface YoutubeProps {
  video: YoutubeVideo
  progress?: ProgressItem
  mode?: 'full' | 'delete-only'
  onDeleted?: () => void
  className?: string
}

interface CoreProps {
  title: string
  watched: boolean
  mode: 'full' | 'delete-only'
  canDelete: boolean
  onSetWatched: (watched: boolean) => void
  /** Runs the deletion; `onSuccess` is called once the server confirmed. */
  onDelete: (onSuccess: () => void) => void
  deletePending: boolean
  deleteError: string | null
  resetDelete: () => void
  deleteNote: string
  onDeleted?: () => void
  className?: string
}

const MENU_W = 208
const MENU_H_ESTIMATE = 96

export function VodMenu({ vod, progress, mode = 'full', onDeleted, className }: Props) {
  const caps = useCapabilities()
  const setWatched = useSetWatched()
  const del = useDeleteVod()
  return (
    <ItemMenu
      title={vod.title}
      watched={!!progress?.watched}
      mode={mode}
      canDelete={caps.delete}
      onSetWatched={(watched) => setWatched.mutate({ vod, watched })}
      onDelete={(onSuccess) => del.mutate(vod, { onSuccess })}
      deletePending={del.isPending}
      deleteError={del.isError ? deleteErrorMessage(del.error) : null}
      resetDelete={del.reset}
      deleteNote="This permanently deletes the video, chat and thumbnails from the server."
      onDeleted={onDeleted}
      className={className}
    />
  )
}

/** Same menu for a YouTube video (Delete only when the server has YOUTUBE_DELETE on). */
export function YoutubeMenu({ video, progress, mode = 'full', onDeleted, className }: YoutubeProps) {
  const caps = useCapabilities()
  const setWatched = useSetYoutubeWatched()
  const del = useDeleteYoutube()
  return (
    <ItemMenu
      title={video.title}
      watched={!!progress?.watched}
      mode={mode}
      canDelete={caps.youtubeDelete}
      onSetWatched={(watched) => setWatched.mutate({ video, watched })}
      onDelete={(onSuccess) => del.mutate(video, { onSuccess })}
      deletePending={del.isPending}
      deleteError={del.isError ? deleteYoutubeErrorMessage(del.error) : null}
      resetDelete={del.reset}
      deleteNote="This permanently deletes the video file, its info and thumbnail from the server."
      onDeleted={onDeleted}
      className={className}
    />
  )
}

function ItemMenu({
  title: itemTitle,
  watched,
  mode,
  canDelete,
  onSetWatched,
  onDelete,
  deletePending,
  deleteError,
  resetDelete,
  deleteNote,
  onDeleted,
  className,
}: CoreProps) {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const btn = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()

  const close = useCallback((refocus = false) => {
    setOpen(false)
    if (refocus) btn.current?.focus()
  }, [])

  // Position under the button (flip above when there's no room), right-aligned.
  useLayoutEffect(() => {
    if (!open || !btn.current) return
    const r = btn.current.getBoundingClientRect()
    const left = Math.max(8, Math.min(r.right - MENU_W, window.innerWidth - MENU_W - 8))
    const below = r.bottom + 4
    const top = below + MENU_H_ESTIMATE > window.innerHeight ? Math.max(8, r.top - 4 - MENU_H_ESTIMATE) : below
    setPos({ top, left })
  }, [open])

  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (menu.current?.contains(t) || btn.current?.contains(t)) return
      close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close(true)
      }
    }
    const onAway = () => close()
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onAway)
    window.addEventListener('scroll', onAway, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onAway)
      window.removeEventListener('scroll', onAway, true)
    }
  }, [open, close])

  const onMenuKey = (e: React.KeyboardEvent) => {
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') items[(i + 1) % items.length]?.focus()
    else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length]?.focus()
    else if (e.key === 'Home') items[0]?.focus()
    else if (e.key === 'End') items[items.length - 1]?.focus()
    else if (e.key === 'Tab') close()
    else return
    if (e.key !== 'Tab') e.preventDefault()
  }

  if (mode === 'delete-only' && !canDelete) return null

  const stop = (e: React.SyntheticEvent) => e.stopPropagation()

  return (
    <div className={className} onClick={stop}>
      <button
        ref={btn}
        type="button"
        aria-label={`Actions for ${itemTitle || 'video'}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(e) => {
          e.preventDefault()
          setOpen((o) => !o)
        }}
        className="vod-menu-btn grid size-8 place-items-center rounded-full bg-black/65 text-white backdrop-blur hover:bg-black/85 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <MoreVertical className="size-4" />
      </button>

      {open &&
        createPortal(
          <div
            ref={menu}
            id={menuId}
            role="menu"
            aria-label="Video actions"
            onKeyDown={onMenuKey}
            style={{ position: 'fixed', top: pos.top, left: pos.left, width: MENU_W }}
            className="z-50 overflow-hidden rounded-lg border border-line bg-surface-2 py-1 text-sm shadow-xl"
          >
            {mode === 'full' && (
              <MenuItem
                onClick={() => {
                  close(true)
                  onSetWatched(!watched)
                }}
              >
                {watched ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                {watched ? 'Mark as unwatched' : 'Mark as watched'}
              </MenuItem>
            )}
            {canDelete && (
              <MenuItem
                danger
                onClick={() => {
                  close()
                  resetDelete()
                  setConfirming(true)
                }}
              >
                <Trash2 className="size-4" />
                Delete video…
              </MenuItem>
            )}
          </div>,
          document.body,
        )}

      {confirming &&
        createPortal(
          <ConfirmDelete
            title={itemTitle || 'Untitled'}
            note={deleteNote}
            pending={deletePending}
            error={deleteError}
            onCancel={() => {
              setConfirming(false)
              btn.current?.focus()
            }}
            onConfirm={() =>
              onDelete(() => {
                setConfirming(false)
                onDeleted?.()
              })
            }
          />,
          document.body,
        )}
    </div>
  )
}

function MenuItem({ children, onClick, danger }: { children: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={clsx(
        'flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none hover:bg-white/10 focus-visible:bg-white/10',
        danger ? 'text-red-400' : 'text-white',
      )}
    >
      {children}
    </button>
  )
}

function ConfirmDelete({
  title,
  note,
  pending,
  error,
  onCancel,
  onConfirm,
}: {
  title: string
  note: string
  pending: boolean
  error: string | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const cancelBtn = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descId = useId()

  useEffect(() => {
    cancelBtn.current?.focus()
  }, [])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (!pending) onCancel()
    } else if (e.key === 'Tab') {
      // Keep focus inside the dialog.
      const f = [...(ref.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])]
      if (f.length === 0) return
      const first = f[0]
      const last = f[f.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }

  return (
    <div
      className="fixed inset-0 z-[55] grid place-items-center bg-black/70 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !pending) onCancel()
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onKeyDown={onKeyDown}
        className="w-full max-w-sm rounded-xl border border-line bg-surface p-5 shadow-2xl"
      >
        <h2 id={titleId} className="text-base font-semibold">
          Delete video?
        </h2>
        <p className="mt-2 line-clamp-3 break-words text-sm font-medium text-accent">{title}</p>
        <p id={descId} className="mt-2 text-sm text-muted">
          {note}
        </p>
        {error && (
          <p role="alert" className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelBtn}
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="rounded-lg border border-line px-4 py-1.5 text-sm hover:border-accent disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending}
            className="flex min-w-24 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-70"
          >
            {pending && <Loader2 className="size-4 animate-spin" aria-label="Deleting" />}
            Delete
          </button>
        </div>
      </div>
    </div>
  )
}
