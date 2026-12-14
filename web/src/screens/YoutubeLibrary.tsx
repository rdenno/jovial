import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { Loader2, Search, TriangleAlert, X } from 'lucide-react'
import { clsx } from 'clsx'
import { useYoutubeChannels, useYoutubeProgressMap, useYoutubeVideosInfinite } from '../api/hooks'
import { YoutubeCard } from '../components/YoutubeCard'

export default function YoutubeLibrary() {
  const [params, setParams] = useSearchParams()
  const channelId = params.get('channel') ?? ''
  const q = params.get('q') ?? ''
  const [text, setText] = useState(q)

  // Debounce the search box into the URL (replace, so Back isn't polluted).
  useEffect(() => {
    if (text === q) return
    const t = window.setTimeout(() => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (text.trim()) next.set('q', text)
          else next.delete('q')
          return next
        },
        { replace: true },
      )
    }, 250)
    return () => window.clearTimeout(t)
  }, [text, q, setParams])

  const setChannel = (id: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        if (id) next.set('channel', id)
        else next.delete('channel')
        return next
      },
      { replace: true },
    )

  const channels = useYoutubeChannels()
  const videosQuery = useYoutubeVideosInfinite(channelId, q.trim())
  const progress = useYoutubeProgressMap()
  const progressMap = progress.data

  const videos = useMemo(() => videosQuery.data?.pages.flatMap((p) => p.items) ?? [], [videosQuery.data])
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = videosQuery
  const totalAll = channels.data?.reduce((n, c) => n + c.videoCount, 0)

  // Infinite scroll
  const sentinel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinel.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage()
      },
      { rootMargin: '800px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, videos.length])

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-5">
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative sm:w-80">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Search titles"
            className="w-full rounded-lg border border-line bg-surface py-2 pl-9 pr-8 text-sm outline-none placeholder:text-muted focus:border-accent"
          />
          {text && (
            <button
              aria-label="Clear search"
              onClick={() => setText('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:text-white"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Chip active={!channelId} onClick={() => setChannel('')}>
            All{totalAll !== undefined && <Count n={totalAll} />}
          </Chip>
          {channels.data?.map((c) => (
            <Chip key={c.id} active={channelId === c.id} onClick={() => setChannel(channelId === c.id ? '' : c.id)}>
              {c.name}
              <Count n={c.videoCount} />
            </Chip>
          ))}
        </div>
      </div>

      {videosQuery.isPending ? (
        <Centered>
          <Loader2 className="size-6 animate-spin text-accent" />
        </Centered>
      ) : videosQuery.isError ? (
        <Centered>
          <div className="text-center">
            <TriangleAlert className="mx-auto mb-2 size-6 text-red-400" />
            <p className="text-sm text-muted">Could not load videos.</p>
            <button
              onClick={() => void videosQuery.refetch()}
              className="mt-3 rounded-lg border border-line px-3 py-1.5 text-sm hover:border-accent"
            >
              Retry
            </button>
          </div>
        </Centered>
      ) : (
        <>
          {videos.length === 0 ? (
            <p className="py-16 text-center text-muted">{channelId || q.trim() ? 'No videos match.' : 'No YouTube videos yet.'}</p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-4">
              {videos.map((v) => (
                <YoutubeCard key={v.id} video={v} progress={progressMap?.get(v.id)} />
              ))}
            </div>
          )}
          <div ref={sentinel} className="flex h-16 items-center justify-center">
            {isFetchingNextPage ? (
              <Loader2 className="size-5 animate-spin text-muted" />
            ) : hasNextPage ? (
              <button onClick={() => void fetchNextPage()} className="rounded-lg border border-line px-4 py-1.5 text-sm hover:border-accent">
                Load more
              </button>
            ) : null}
          </div>
        </>
      )}
    </div>
  )
}

function Count({ n }: { n: number }) {
  return <span className="ml-1.5 text-xs opacity-70">{n}</span>
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={clsx(
        'rounded-full border px-3 py-1 text-sm transition',
        active ? 'border-accent bg-accent text-bg font-semibold' : 'border-line bg-surface text-muted hover:border-accent/60 hover:text-white',
      )}
    >
      {children}
    </button>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="grid place-items-center py-24">{children}</div>
}
