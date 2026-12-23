import { useQuery } from '@tanstack/react-query'
import { useCapabilities } from './hooks'
import { request } from './http'

/** A silent or idle section of a video that the player offers to skip. Times in seconds. */
export interface SkipSegment {
  start: number
  end: number
  /** "silence": no sound; "idle": nobody talks and the picture stands still (music may play). */
  kind: 'silence' | 'idle'
}

const NONE: SkipSegment[] = []

/** Skippable sections of one video (`ganymede:<id>` / `youtube:<id>`). Empty until the server has analyzed it. */
export function useSkips(key: string | undefined): SkipSegment[] {
  const caps = useCapabilities()
  const q = useQuery({
    queryKey: ['skips', key],
    enabled: !!key && caps.skips,
    queryFn: async ({ signal }) => {
      const res = await request(`/sync/v1/skips/${encodeURIComponent(key!)}`, { signal })
      return (await res.json()) as { status: string; segments: SkipSegment[] }
    },
    // Not analyzed yet: look again every now and then while the video is open
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? 60_000 : false),
    staleTime: 5 * 60_000,
    retry: false,
  })
  return q.data?.segments ?? NONE
}
