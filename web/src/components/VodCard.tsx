import { Link } from 'react-router'
import { Check, Radio } from 'lucide-react'
import { clsx } from 'clsx'
import { mediaUrl, thumbnailUrl } from '../api/ganymede'
import type { ProgressItem, Vod } from '../api/types'
import { VodMenu } from './VodMenu'
import { formatDate, formatDuration, isResumable } from '../lib/format'

export function VodCard({ vod, progress }: { vod: Vod; progress?: ProgressItem }) {
  const channel = vod.edges?.channel
  const thumb = thumbnailUrl(vod)
  const posMs = progress?.position_ms ?? 0
  const watched = !!progress?.watched
  const fraction = vod.duration > 0 ? Math.min(1, posMs / (vod.duration * 1000)) : 0
  const resumable = progress ? isResumable(posMs, vod.duration, watched) : false
  const inProgress = vod.status !== 'completed'

  return (
    <div className="group relative overflow-hidden rounded-xl border border-line bg-surface transition hover:border-accent/60 hover:-translate-y-0.5">
    <Link to={`/watch/${vod.id}`} className="block">
      <div className="relative aspect-video bg-surface-2">
        {thumb && <img src={thumb} alt="" loading="lazy" className="size-full object-cover" />}
        {inProgress && (
          <span className="absolute left-2 top-2 flex items-center gap-1 rounded bg-red-600 px-1.5 py-0.5 text-[11px] font-semibold uppercase">
            <Radio className="size-3" />
            {vod.status === 'recording' || vod.status === 'in_progress' ? 'Recording' : vod.status}
          </span>
        )}
        {watched && (
          <span className="absolute right-11 top-2 grid size-6 place-items-center rounded-full bg-emerald-600" title="Watched">
            <Check className="size-4" />
          </span>
        )}
        {vod.duration > 0 && (
          <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 text-xs tabular-nums">
            {formatDuration(vod.duration)}
          </span>
        )}
        {(resumable || watched) && fraction > 0 && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
            <div className={clsx('h-full', watched ? 'bg-emerald-500' : 'bg-accent-strong')} style={{ width: `${(watched ? 1 : fraction) * 100}%` }} />
          </div>
        )}
      </div>
      <div className="p-3">
        <h3 className="line-clamp-2 text-sm font-medium leading-snug group-hover:text-white">{vod.title || 'Untitled'}</h3>
        <div className="mt-2 flex items-center gap-2 text-xs text-muted">
          {channel?.image_path && <img src={mediaUrl(channel.image_path)} alt="" loading="lazy" className="size-4 rounded-full" />}
          <span className="truncate text-accent">{channel?.display_name}</span>
          <span className="shrink-0">· {formatDate(vod.streamed_at ?? vod.created_at)}</span>
        </div>
        {resumable && <div className="mt-1 text-xs text-muted">Resume at {formatDuration(posMs / 1000)}</div>}
      </div>
    </Link>
    <VodMenu vod={vod} progress={progress} className="absolute right-1.5 top-1.5 z-10" />
    </div>
  )
}
