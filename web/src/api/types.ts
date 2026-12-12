// Types mirror the JSON actually returned by Ganymede (observed from a live server) and jovial-server.

export interface Envelope<T> {
  success: boolean
  data: T
  message?: string
}

export interface Channel {
  id: string
  ext_id: string
  name: string
  display_name: string
  image_path?: string
  retention_days?: number
  storage_size_bytes?: number
}

export interface Vod {
  id: string
  ext_id: string
  platform?: string
  /** "live" | "archive" | "highlight" | "upload" | "clip" ... */
  type: string
  title: string
  /** seconds */
  duration: number
  views: number
  resolution?: string
  /** "completed" once the archive is finished; anything else is still recording/processing. */
  status: string
  thumbnail_path?: string
  web_thumbnail_path?: string
  video_path?: string
  video_hls_path?: string
  chat_path?: string
  sprite_thumbnails_enabled?: boolean
  sprite_thumbnails_images?: string[]
  /** seconds between thumbnails */
  sprite_thumbnails_interval?: number
  sprite_thumbnails_width?: number
  sprite_thumbnails_height?: number
  sprite_thumbnails_rows?: number
  sprite_thumbnails_columns?: number
  streamed_at?: string
  created_at?: string
  updated_at?: string
  edges?: { channel?: Channel }
}

export interface VodPage {
  offset: number
  limit: number
  total_count: number
  pages: number
  data: Vod[]
}

export interface ChatBadgeRef {
  _id: string
  version: string
}

export interface ChatFragment {
  text: string
  emoticon: { emoticon_id: string; emoticon_set_id?: string } | null
}

export interface ChatComment {
  _id: string
  content_offset_seconds: number
  commenter: { display_name: string; name?: string; _id?: string }
  message: {
    body: string
    fragments?: ChatFragment[] | null
    is_action?: boolean
    user_badges?: ChatBadgeRef[] | null
    user_color?: string | null
  }
}

/** One entry of /api/v1/vod/:id/chat/emotes. `url` is raw base64 image data when type === "embed". */
export interface GanymedeEmote {
  id: string
  name: string
  url: string
  type?: string
  source?: string
  width?: number | string
  height?: number | string
}

/** One entry of /api/v1/vod/:id/chat/badges. Image fields are data URIs or URLs (or empty). */
export interface GanymedeBadge {
  name: string
  version: string
  image_url_1x?: string
  image_url_2x?: string
  image_url_4x?: string
  title?: string
}

/** jovial-server progress item (docs/sync-api.md). */
export interface ProgressItem {
  key: string
  position_ms: number
  duration_ms: number | null
  watched: boolean
  updated_at: number
  device?: string
  applied?: boolean
}

export interface ProgressWrite {
  position_ms: number
  duration_ms?: number | null
  watched?: boolean
  updated_at?: number
  device?: string
}
