import { Cloud, CloudAlert, CloudUpload } from 'lucide-react'
import type { SyncStatus } from '../lib/progress'

export function SyncIndicator({ status }: { status: SyncStatus }) {
  if (status === 'idle') return null
  const label = { saving: 'Saving progress', ok: 'Progress synced', error: 'Progress sync unavailable' }[status]
  const Icon = status === 'saving' ? CloudUpload : status === 'error' ? CloudAlert : Cloud
  return (
    <span title={label} aria-label={label} className={status === 'error' ? 'text-amber-400' : 'text-muted'}>
      <Icon className="size-4" />
    </span>
  )
}
