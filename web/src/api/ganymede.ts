import { getJson } from './http'
import type {
  Channel,
  ChatComment,
  Envelope,
  GanymedeBadge,
  GanymedeEmote,
  Vod,
  VodPage,
} from './types'

const BASE = '/api/v1'

export const VOD_PAGE_SIZE = 30

export async function fetchVodPage(offset: number, limit = VOD_PAGE_SIZE, signal?: AbortSignal): Promise<VodPage> {
  const r = await getJson<Envelope<VodPage>>(`${BASE}/vod/paginate?limit=${limit}&offset=${offset}`, { signal })
  return r.data
}

export async function fetchChannels(signal?: AbortSignal): Promise<Channel[]> {
  const r = await getJson<Envelope<Channel[]>>(`${BASE}/channel`, { signal })
  return r.data ?? []
}

export async function fetchVod(id: string, signal?: AbortSignal): Promise<Vod> {
  const r = await getJson<Envelope<Vod>>(`${BASE}/vod/${encodeURIComponent(id)}?with_channel=true`, { signal })
  return r.data
}

/** Comments with start <= offset < end (seconds). */
export async function fetchChatRange(
  id: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<ChatComment[]> {
  const r = await getJson<Envelope<ChatComment[] | null>>(
    `${BASE}/vod/${encodeURIComponent(id)}/chat?start=${start}&end=${end}`,
    { signal },
  )
  return r.data ?? []
}

/** The `count` comments right before `start` seconds. */
export async function fetchChatSeek(
  id: string,
  start: number,
  count = 35,
  signal?: AbortSignal,
): Promise<ChatComment[]> {
  const r = await getJson<Envelope<ChatComment[] | null>>(
    `${BASE}/vod/${encodeURIComponent(id)}/chat/seek?start=${start}&count=${count}`,
    { signal },
  )
  return r.data ?? []
}

/** The streamer's numeric Twitch user id, read from the chat file. */
export async function fetchChatUserId(id: string, signal?: AbortSignal): Promise<string | null> {
  const r = await getJson<Envelope<number | null>>(`${BASE}/vod/${encodeURIComponent(id)}/chat/userid`, { signal })
  return r.data ? String(r.data) : null
}

/** Huge (tens of MB: every image is base64). Callers must cache it. */
export async function fetchChatEmotes(id: string, signal?: AbortSignal): Promise<GanymedeEmote[]> {
  const r = await getJson<Envelope<GanymedeEmote[] | null>>(`${BASE}/vod/${encodeURIComponent(id)}/chat/emotes`, { signal })
  return r.data ?? []
}

export async function fetchChatBadges(id: string, signal?: AbortSignal): Promise<GanymedeBadge[]> {
  const r = await getJson<Envelope<GanymedeBadge[] | null>>(`${BASE}/vod/${encodeURIComponent(id)}/chat/badges`, { signal })
  return r.data ?? []
}

/** Turns a server file path like /data/videos/x/y.mp4 into a URL on this origin. */
export function mediaUrl(path: string | undefined | null): string {
  if (!path) return ''
  if (/^https?:\/\//i.test(path)) return path
  const withSlash = path.startsWith('/') ? path : `/${path}`
  return withSlash
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%40/g, '@').replace(/%3A/gi, ':').replace(/%2B/gi, '+'))
    .join('/')
}

export function thumbnailUrl(vod: Vod): string {
  return mediaUrl(vod.web_thumbnail_path || vod.thumbnail_path)
}

/** Original Ganymede URL of the video file (/data/videos/...). Fallback source. */
export function videoUrl(vod: Vod): string {
  return mediaUrl(vod.video_path)
}

const VIDEOS_PREFIX = '/data/videos/'

/**
 * jovial-server's media route (proxied at /media/), which serves the same file with a corrected
 * MP4 header so Firefox shows the real duration. Empty when the path is not under /data/videos/.
 */
export function proxiedVideoUrl(vod: Vod): string {
  const rel = videoRelPath(vod)
  return rel ? mediaUrl(`/media/${rel}`) : ''
}

/** Path of the video file below /data/videos/, or '' when it is elsewhere. */
function videoRelPath(vod: Vod): string {
  const p = vod.video_path
  if (!p) return ''
  const withSlash = p.startsWith('/') ? p : `/${p}`
  if (!withSlash.startsWith(VIDEOS_PREFIX) || withSlash.length === VIDEOS_PREFIX.length) return ''
  return withSlash.slice(VIDEOS_PREFIX.length)
}

/** Playback qualities: the original file, or one of jovial-server's on-demand transcodes. */
export type Quality = 'source' | '360p' | 'audio'

/**
 * HLS playlist of a lower quality made by jovial-server (proxied at /hls/ to /v1/hls/ganymede/).
 * Empty when the video file is not under /data/videos/.
 */
export function hlsVideoUrl(vod: Vod, quality: Exclude<Quality, 'source'>): string {
  const rel = videoRelPath(vod)
  return rel ? mediaUrl(`/hls/${rel}/${quality}/index.m3u8`) : ''
}
