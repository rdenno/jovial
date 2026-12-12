import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQueries } from '@tanstack/react-query'
import { Loader2, Search, TriangleAlert, X } from 'lucide-react'
import { clsx } from 'clsx'
import { fetchVod } from '../api/ganymede'
import { queryKeys, useChannels, useProgressMap, useVodsInfinite } from '../api/hooks'
import type { ProgressItem, Vod } from '../api/types'
import { VodCard } from '../components/VodCard'
import { isResumable } from '../lib/format'

const CONTINUE_LIMIT = 12

export default function LibraryScreen() {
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

  const channels = useChannels()
  const vodsQuery = useVodsInfinite()
  const progress = useProgressMap()

  const vods = useMemo(() => vodsQuery.data?.pages.flatMap((p) => p.data) ?? [], [vodsQuery.data])
  const filtersActive = !!channelId || !!q.trim()

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return vods.filter((v) => {
      if (channelId && v.edges?.channel?.id !== channelId) return false
      if (!needle) return true
      return (
        v.title.toLowerCase().includes(needle) ||
        (v.edges?.channel?.display_name ?? '').toLowerCase().includes(needle)
      )
    })
  }, [vods, channelId, q])

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = vodsQuery

  // Filters are client-side, so when one is active keep loading until everything is searched.
  useEffect(() => {
    if (filtersActive && hasNextPage && !isFetchingNextPage) void fetchNextPage()
  }, [filtersActive, hasNextPage, isFetchingNextPage, fetchNextPage])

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
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, filtered.length])

  const progressMap = progress.data
  const continueItems = useMemo(() => {
    if (!progressMap) return []
    return [...progressMap.entries()]
      .filter(([, p]) => isResumable(p.position_ms, (p.duration_ms ?? 0) / 1000, p.watched))
      .sort((a, b) => b[1].updated_at - a[1].updated_at)
      .slice(0, CONTINUE_LIMIT)
  }, [progressMap])

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-5">
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative sm:w-80">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Search titles and channels"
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
            All
          </Chip>
          {channels.data?.map((c) => (
            <Chip key={c.id} active={channelId === c.id} onClick={() => setChannel(channelId === c.id ? '' : c.id)}>
              {c.display_name}
            </Chip>
          ))}
        </div>
      </div>

      {!filtersActive && continueItems.length > 0 && (
        <ContinueRow items={continueItems} vods={vods} progressMap={progressMap!} />
      )}

      {vodsQuery.isPending ? (
        <Centered>
          <Loader2 className="size-6 animate-spin text-accent" />
        </Centered>
      ) : vodsQuery.isError ? (
        <Centered>
          <div className="text-center">
            <TriangleAlert className="mx-auto mb-2 size-6 text-red-400" />
            <p className="text-sm text-muted">Could not load videos.</p>
            <button
              onClick={() => void vodsQuery.refetch()}
              className="mt-3 rounded-lg border border-line px-3 py-1.5 text-sm hover:border-accent"
            >
              Retry
            </button>
          </div>
        </Centered>
      ) : (
        <>
          {continueItems.length > 0 && !filtersActive && <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted">All videos</h2>}
          {filtered.length === 0 && !hasNextPage ? (
            <p className="py-16 text-center text-muted">No videos match.</p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-4">
              {filtered.map((v) => (
                <VodCard key={v.id} vod={v} progress={progressMap?.get(v.id)} />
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

function ContinueRow({
  items,
  vods,
  progressMap,
}: {
  items: [string, ProgressItem][]
  vods: Vod[]
  progressMap: Map<string, ProgressItem>
}) {
  const known = useMemo(() => new Map(vods.map((v) => [v.id, v])), [vods])
  // Older VODs may not be on a loaded page yet: fetch just those.
  const missing = items.map(([id]) => id).filter((id) => !known.has(id))
  const fetched = useQueries({
    queries: missing.map((id) => ({
      queryKey: queryKeys.vod(id),
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchVod(id, signal),
      staleTime: 5 * 60_000,
      retry: false,
    })),
  })
  const extra = new Map<string, Vod>()
  fetched.forEach((r) => r.data && extra.set(r.data.id, r.data))
  const resolved = items.map(([id]) => known.get(id) ?? extra.get(id)).filter((v): v is Vod => !!v)
  if (resolved.length === 0) return null

  return (
    <section className="mb-8">
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted">Continue watching</h2>
      <div className="-mx-4 flex gap-4 overflow-x-auto px-4 pb-2 [scrollbar-width:thin]">
        {resolved.map((v) => (
          <div key={v.id} className="w-[250px] shrink-0 sm:w-[280px]">
            <VodCard vod={v} progress={progressMap.get(v.id)} />
          </div>
        ))}
      </div>
    </section>
  )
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
