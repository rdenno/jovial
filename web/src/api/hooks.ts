import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { fetchChannels, fetchVod, fetchVodPage } from './ganymede'
import { DEVICE, deleteVod, fetchCapabilities, getAllProgress, putProgress, vodIdFromKey, vodKey, type Capabilities } from './sync'
import { SessionExpiredError } from './http'
import type { ProgressItem, Vod, VodPage } from './types'
import { markDeleted } from '../lib/progress'
import { useToast } from '../lib/toast'

export const queryKeys = {
  channels: ['channels'] as const,
  vods: ['vods'] as const,
  vod: (id: string) => ['vod', id] as const,
  progress: ['progress'] as const,
  capabilities: ['capabilities'] as const,
}

export function useChannels() {
  return useQuery({ queryKey: queryKeys.channels, queryFn: ({ signal }) => fetchChannels(signal), staleTime: 5 * 60_000 })
}

export function useVodsInfinite() {
  return useInfiniteQuery({
    queryKey: queryKeys.vods,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => fetchVodPage(pageParam, undefined, signal),
    getNextPageParam: (last) => {
      const next = last.offset + last.data.length
      return last.data.length > 0 && next < last.total_count ? next : undefined
    },
    staleTime: 30_000,
  })
}

export function useVod(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.vod(id ?? ''),
    queryFn: ({ signal }) => fetchVod(id!, signal),
    enabled: !!id && enabled,
    // Always fresh when opening the player: file paths can change after the list was loaded.
    staleTime: 0,
    gcTime: 60_000,
  })
}

/** Progress for every Ganymede VOD, keyed by VOD id. Sync problems yield an empty map, never an error. */
export function useProgressMap() {
  return useQuery({
    queryKey: queryKeys.progress,
    queryFn: async ({ signal }) => {
      const map = new Map<string, ProgressItem>()
      try {
        for (const item of await getAllProgress(signal)) {
          const id = vodIdFromKey(item.key)
          if (id) map.set(id, item)
        }
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e
        // Sync server unreachable: library still works without progress.
      }
      return map
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  })
}

const NO_CAPS: Capabilities = { delete: false, media: false, qualities: [] }

/** What jovial-server can do. Any failure (old server, offline) means "nothing optional". */
export function useCapabilities(): Capabilities {
  const q = useQuery({
    queryKey: queryKeys.capabilities,
    queryFn: async ({ signal }) => {
      try {
        return await fetchCapabilities(signal)
      } catch {
        return NO_CAPS
      }
    },
    staleTime: 10 * 60_000,
    retry: false,
  })
  return q.data ?? NO_CAPS
}

/** Delete a VOD on the server and drop it from every cached library query. */
export function useDeleteVod() {
  const qc = useQueryClient()
  const toast = useToast()
  return useMutation({
    mutationFn: (vod: Vod) => deleteVod(vod.id),
    onSuccess: (_void, vod) => {
      markDeleted(vod.id)
      qc.setQueriesData<InfiniteData<VodPage>>({ queryKey: queryKeys.vods }, (old) =>
        old
          ? {
              ...old,
              pages: old.pages.map((p) => {
                const data = p.data.filter((v) => v.id !== vod.id)
                return data.length === p.data.length ? p : { ...p, data, total_count: Math.max(0, p.total_count - 1) }
              }),
            }
          : old,
      )
      qc.setQueryData<Map<string, ProgressItem>>(queryKeys.progress, (old) => {
        if (!old?.has(vod.id)) return old
        const next = new Map(old)
        next.delete(vod.id)
        return next
      })
      qc.removeQueries({ queryKey: queryKeys.vod(vod.id), type: 'inactive' })
      void qc.invalidateQueries({ queryKey: queryKeys.vods })
      void qc.invalidateQueries({ queryKey: queryKeys.progress })
      toast(`Deleted \u201c${vod.title || 'Untitled'}\u201d`)
    },
  })
}

/** Mark a VOD watched (position = end) or unwatched (position 0), optimistically mirrored into the cache. */
export function useSetWatched() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ vod, watched }: { vod: Vod; watched: boolean }) => {
      const durMs = Math.round(vod.duration * 1000)
      const body = {
        position_ms: watched ? durMs : 0,
        duration_ms: durMs > 0 ? durMs : null,
        watched,
        updated_at: Date.now(),
        device: DEVICE,
      }
      qc.setQueryData<Map<string, ProgressItem>>(queryKeys.progress, (old) => {
        const next = new Map(old ?? [])
        next.set(vod.id, { key: vodKey(vod.id), ...body, duration_ms: body.duration_ms })
        return next
      })
      return putProgress(vodKey(vod.id), body)
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: queryKeys.progress }),
  })
}
