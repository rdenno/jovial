import { useEffect } from 'react'
import { useSearchParams } from 'react-router'
import { Loader2 } from 'lucide-react'
import { clsx } from 'clsx'
import { useCapabilitiesState } from '../api/hooks'
import { loadJson, saveJson } from '../lib/storage'
import TwitchLibrary from './TwitchLibrary'
import YoutubeLibrary from './YoutubeLibrary'

const TAB_KEY = 'jovial.libraryTab'
type Source = 'twitch' | 'youtube'

/** Library with a "Twitch" tab (Ganymede) and, when the server lists a YouTube folder, a "YouTube" tab. */
export default function LibraryScreen() {
  const [params, setParams] = useSearchParams()
  const { caps, loaded } = useCapabilitiesState()
  const param = params.get('source')
  const wanted: Source =
    param === 'youtube' || param === 'twitch' ? param : loadJson<{ source: Source }>(TAB_KEY, { source: 'twitch' }).source === 'youtube' ? 'youtube' : 'twitch'
  const source: Source = wanted === 'youtube' && caps.youtube ? 'youtube' : 'twitch'
  // Until capabilities arrive we can't tell whether the YouTube tab exists.
  const resolving = wanted === 'youtube' && !loaded

  useEffect(() => {
    if (loaded && !resolving) saveJson(TAB_KEY, { source })
  }, [source, loaded, resolving])

  const choose = (next: Source) => {
    if (next === source) return
    // Channel/search belong to one tab; start the other one clean.
    setParams(next === 'youtube' ? { source: 'youtube' } : { source: 'twitch' }, { replace: true })
  }

  return (
    <>
      {caps.youtube && (
        <div className="mx-auto max-w-[1600px] px-4 pt-4">
          <div role="tablist" aria-label="Library" className="flex gap-1 border-b border-line">
            {(['twitch', 'youtube'] as const).map((s) => (
              <button
                key={s}
                role="tab"
                aria-selected={source === s}
                onClick={() => choose(s)}
                className={clsx(
                  '-mb-px border-b-2 px-4 py-2 text-sm font-medium transition',
                  source === s ? 'border-accent text-white' : 'border-transparent text-muted hover:text-white',
                )}
              >
                {s === 'twitch' ? 'Twitch' : 'YouTube'}
              </button>
            ))}
          </div>
        </div>
      )}
      {resolving ? (
        <div className="grid place-items-center py-24">
          <Loader2 className="size-6 animate-spin text-accent" />
        </div>
      ) : source === 'youtube' ? (
        <YoutubeLibrary />
      ) : (
        <TwitchLibrary />
      )}
    </>
  )
}
