import { HttpError, getJson, request } from './http'

// YouTube source: jovial-server lists videos that Pinchflat downloaded (docs/sync-api.md "Sources").
// The proxy strips /sync and injects the bearer token, so no Authorization header here.
const BASE = '/sync/v1/sources/youtube'

export const YT_PAGE_SIZE = 48

export interface YoutubeChannel {
  id: string
  name: string
  videoCount: number
  /** epoch ms */
  latestPublishedAt: number | null
}

export interface YoutubeChapter {
  /** seconds */
  start: number
  end: number
  title: string
}

export interface YoutubeVideo {
  id: string
  title: string
  description: string
  channelId: string
  channel: string
  /** epoch ms */
  publishedAt: number
  /** "YYYY-MM-DD" */
  uploadDate: string
  durationSec: number
  width?: number | null
  height?: number | null
  viewCount?: number | null
  wasLive?: boolean
  chapters: YoutubeChapter[]
  /** Path below the server's YouTube root; may already be URL-encoded per segment. */
  mediaPath: string
  thumbPath: string | null
}

export interface YoutubePage {
  items: YoutubeVideo[]
  total: number
}

/** Key of a video in the progress API. */
export const ytKey = (videoId: string) => `youtube:${videoId}`
export const ytIdFromKey = (key: string) => (key.startsWith('youtube:') ? key.slice('youtube:'.length) : null)

export async function fetchYoutubeChannels(signal?: AbortSignal): Promise<YoutubeChannel[]> {
  const body = await getJson<{ items?: YoutubeChannel[] }>(`${BASE}/channels`, { signal })
  return body.items ?? []
}

export async function fetchYoutubeVideos(
  params: { channel?: string; q?: string; limit?: number; offset?: number },
  signal?: AbortSignal,
): Promise<YoutubePage> {
  const sp = new URLSearchParams()
  if (params.channel) sp.set('channel', params.channel)
  if (params.q?.trim()) sp.set('q', params.q.trim())
  sp.set('limit', String(params.limit ?? YT_PAGE_SIZE))
  sp.set('offset', String(params.offset ?? 0))
  const body = await getJson<Partial<YoutubePage>>(`${BASE}/videos?${sp}`, { signal })
  return { items: body.items ?? [], total: body.total ?? 0 }
}

export async function fetchYoutubeVideo(id: string, signal?: AbortSignal): Promise<YoutubeVideo> {
  const v = await getJson<YoutubeVideo>(`${BASE}/videos/${encodeURIComponent(id)}`, { signal })
  return { ...v, chapters: Array.isArray(v.chapters) ? v.chapters : [] }
}

/** Asks the server to rescan its folder now; best effort. */
export async function rescanYoutube(): Promise<void> {
  await request(`${BASE}/rescan`, { method: 'POST' })
}

/** Deletes the video files on the server. Resolves on 204. */
export async function deleteYoutubeVideo(id: string): Promise<void> {
  await request(`/sync/v1/vods/youtube/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** Human-readable text for a failed deleteYoutubeVideo. */
export function deleteYoutubeErrorMessage(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.status === 501) return "Deleting isn't set up on the server"
    if (e.status === 404) return 'The server could not find this video. It may already be deleted.'
    return `Delete failed (HTTP ${e.status})`
  }
  return "Couldn't reach the server"
}

/** Encodes each path segment once, whether or not the server already encoded it. */
function encodeRel(rel: string): string {
  return rel
    .split('/')
    .filter((s) => s.length > 0)
    .map((seg) => {
      let raw = seg
      try {
        raw = decodeURIComponent(seg)
      } catch {
        /* literal % in a raw name */
      }
      return encodeURIComponent(raw).replace(/%40/g, '@').replace(/%3A/gi, ':').replace(/%2B/gi, '+')
    })
    .join('/')
}

export function youtubeThumbUrl(v: Pick<YoutubeVideo, 'thumbPath'>): string {
  return v.thumbPath ? `/media/youtube/${encodeRel(v.thumbPath)}` : ''
}

/** Original file (normal MP4), played directly by the <video> element. */
export function youtubeMediaUrl(v: Pick<YoutubeVideo, 'mediaPath'>): string {
  return v.mediaPath ? `/media/youtube/${encodeRel(v.mediaPath)}` : ''
}

/** Lower-quality HLS playlist made on demand by jovial-server (proxied at /hls/youtube/). */
export function youtubeHlsUrl(v: Pick<YoutubeVideo, 'mediaPath'>, quality: '360p' | 'audio'): string {
  return v.mediaPath ? `/hls/youtube/${encodeRel(v.mediaPath)}/${quality}/index.m3u8` : ''
}
