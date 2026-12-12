import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { fetchChannels, fetchVod, fetchVodPage } from './ganymede'
import { getAllProgress, vodIdFromKey } from './sync'
import { SessionExpiredError } from './http'
import type { ProgressItem } from './types'

export const queryKeys = {
  channels: ['channels'] as const,
  vods: ['vods'] as const,
  vod: (id: string) => ['vod', id] as const,
  progress: ['progress'] as const,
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
