import { Link } from 'react-router'
import { Check } from 'lucide-react'
import { clsx } from 'clsx'
import type { ProgressItem } from '../api/types'
import { youtubeThumbUrl, type YoutubeVideo } from '../api/youtube'
import { YoutubeMenu } from './VodMenu'
import { formatDate, formatDuration, isResumable } from '../lib/format'

export function YoutubeCard({ video, progress }: { video: YoutubeVideo; progress?: ProgressItem }) {
  const thumb = youtubeThumbUrl(video)
  const posMs = progress?.position_ms ?? 0
  const watched = !!progress?.watched
  const fraction = video.durationSec > 0 ? Math.min(1, posMs / (video.durationSec * 1000)) : 0
  const resumable = progress ? isResumable(posMs, video.durationSec, watched) : false

  return (
    <div className="group relative overflow-hidden rounded-xl border border-line bg-surface transition hover:border-accent/60 hover:-translate-y-0.5">
      <Link to={`/watch/youtube/${encodeURIComponent(video.id)}`} className="block">
        <div className="relative aspect-video bg-surface-2">
          {thumb && <img src={thumb} alt="" loading="lazy" className="size-full object-cover" />}
          {watched && (
            <span className="absolute right-11 top-2 grid size-6 place-items-center rounded-full bg-emerald-600" title="Watched">
              <Check className="size-4" />
            </span>
          )}
          {video.durationSec > 0 && (
            <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 text-xs tabular-nums">
              {formatDuration(video.durationSec)}
            </span>
          )}
          {(resumable || watched) && fraction > 0 && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
              <div className={clsx('h-full', watched ? 'bg-emerald-500' : 'bg-accent-strong')} style={{ width: `${(watched ? 1 : fraction) * 100}%` }} />
            </div>
          )}
        </div>
        <div className="p-3">
          <h3 className="line-clamp-2 text-sm font-medium leading-snug group-hover:text-white">{video.title || 'Untitled'}</h3>
          <div className="mt-2 flex items-center gap-2 text-xs text-muted">
            <span className="truncate text-accent">{video.channel}</span>
            <span className="shrink-0">· {formatDate(new Date(video.publishedAt).toISOString())}</span>
          </div>
          {resumable && <div className="mt-1 text-xs text-muted">Resume at {formatDuration(posMs / 1000)}</div>}
        </div>
      </Link>
      <YoutubeMenu video={video} progress={progress} className="absolute right-1.5 top-1.5 z-10" />
    </div>
  )
}
