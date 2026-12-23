import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { fetchChannels, fetchVod, fetchVodPage } from './ganymede'
import { DEVICE, deleteVod, fetchCapabilities, getAllProgress, putProgress, vodIdFromKey, vodKey, type Capabilities } from './sync'
import {
  YT_PAGE_SIZE,
  deleteYoutubeVideo,
  fetchYoutubeChannels,
  fetchYoutubeVideo,
  fetchYoutubeVideos,
  ytIdFromKey,
  ytKey,
  type YoutubePage,
  type YoutubeVideo,
} from './youtube'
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
  ytChannels: ['yt', 'channels'] as const,
  ytVideos: ['yt', 'videos'] as const,
  ytVideo: (id: string) => ['yt', 'video', id] as const,
  ytProgress: ['yt', 'progress'] as const,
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

const NO_CAPS: Capabilities = { delete: false, media: false, qualities: [], youtube: false, youtubeDelete: false, skips: false }

/** What jovial-server can do. Any failure (old server, offline) means "nothing optional". */
export function useCapabilities(): Capabilities {
  return useCapabilitiesState().caps
}

/** Like useCapabilities, plus whether the answer (or its failure) has arrived yet. */
export function useCapabilitiesState(): { caps: Capabilities; loaded: boolean } {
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
  return { caps: q.data ?? NO_CAPS, loaded: q.data !== undefined }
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

// ---- YouTube source ----

export function useYoutubeChannels(enabled = true) {
  return useQuery({
    queryKey: queryKeys.ytChannels,
    queryFn: ({ signal }) => fetchYoutubeChannels(signal),
    enabled,
    staleTime: 60_000,
  })
}

export function useYoutubeVideosInfinite(channel: string, q: string, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.ytVideos, channel, q] as const,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => fetchYoutubeVideos({ channel, q, limit: YT_PAGE_SIZE, offset: pageParam }, signal),
    getNextPageParam: (_last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0)
      const last = pages[pages.length - 1]
      return last.items.length > 0 && loaded < last.total ? loaded : undefined
    },
    enabled,
    staleTime: 30_000,
  })
}

export function useYoutubeVideo(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.ytVideo(id ?? ''),
    queryFn: ({ signal }) => fetchYoutubeVideo(id!, signal),
    enabled: !!id,
    staleTime: 0,
    gcTime: 60_000,
  })
}

/** Progress for every YouTube video, keyed by video id. Sync problems yield an empty map. */
export function useYoutubeProgressMap(enabled = true) {
  return useQuery({
    queryKey: queryKeys.ytProgress,
    queryFn: async ({ signal }) => {
      const map = new Map<string, ProgressItem>()
      try {
        for (const item of await getAllProgress(signal, 'youtube:')) {
          const id = ytIdFromKey(item.key)
          if (id) map.set(id, item)
        }
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e
      }
      return map
    },
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  })
}

/** Delete a YouTube video on the server and drop it from every cached list. */
export function useDeleteYoutube() {
  const qc = useQueryClient()
  const toast = useToast()
  return useMutation({
    mutationFn: (video: YoutubeVideo) => deleteYoutubeVideo(video.id),
    onSuccess: (_void, video) => {
      markDeleted(video.id)
      qc.setQueriesData<InfiniteData<YoutubePage>>({ queryKey: queryKeys.ytVideos }, (old) =>
        old
          ? {
              ...old,
              pages: old.pages.map((p) => {
                const items = p.items.filter((v) => v.id !== video.id)
                return items.length === p.items.length ? p : { ...p, items, total: Math.max(0, p.total - 1) }
              }),
            }
          : old,
      )
      qc.setQueryData<Map<string, ProgressItem>>(queryKeys.ytProgress, (old) => {
        if (!old?.has(video.id)) return old
        const next = new Map(old)
        next.delete(video.id)
        return next
      })
      qc.removeQueries({ queryKey: queryKeys.ytVideo(video.id), type: 'inactive' })
      void qc.invalidateQueries({ queryKey: queryKeys.ytVideos })
      void qc.invalidateQueries({ queryKey: queryKeys.ytChannels })
      void qc.invalidateQueries({ queryKey: queryKeys.ytProgress })
      toast(`Deleted \u201c${video.title || 'Untitled'}\u201d`)
    },
  })
}

/** Mark a YouTube video watched (position = end) or unwatched (position 0). */
export function useSetYoutubeWatched() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ video, watched }: { video: YoutubeVideo; watched: boolean }) => {
      const durMs = Math.round(video.durationSec * 1000)
      const body = {
        position_ms: watched ? durMs : 0,
        duration_ms: durMs > 0 ? durMs : null,
        watched,
        updated_at: Date.now(),
        device: DEVICE,
      }
      qc.setQueryData<Map<string, ProgressItem>>(queryKeys.ytProgress, (old) => {
        const next = new Map(old ?? [])
        next.set(video.id, { key: ytKey(video.id), ...body, duration_ms: body.duration_ms })
        return next
      })
      return putProgress(ytKey(video.id), body)
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: queryKeys.ytProgress }),
  })
}
