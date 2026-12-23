import { HttpError, request } from './http'
import type { ProgressItem, ProgressWrite } from './types'

// The proxy strips /sync and injects the bearer token, so no Authorization header here.
const BASE = '/sync/v1/progress'

export const DEVICE = 'web'

export const vodKey = (vodId: string) => `ganymede:${vodId}`
export const vodIdFromKey = (key: string) => (key.startsWith('ganymede:') ? key.slice('ganymede:'.length) : null)

const keyPath = (key: string) => `${BASE}/${encodeURIComponent(key)}`

export async function getAllProgress(signal?: AbortSignal, prefix = 'ganymede:'): Promise<ProgressItem[]> {
  const res = await request(`${BASE}?prefix=${encodeURIComponent(prefix)}`, { signal })
  const body = (await res.json()) as { items?: ProgressItem[] }
  return body.items ?? []
}

export async function getProgress(key: string, signal?: AbortSignal): Promise<ProgressItem | null> {
  try {
    const res = await request(keyPath(key), { signal })
    return (await res.json()) as ProgressItem
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null
    throw e
  }
}

export async function putProgress(key: string, body: ProgressWrite): Promise<ProgressItem> {
  const res = await request(keyPath(key), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  })
  return (await res.json()) as ProgressItem
}

export interface Capabilities {
  delete: boolean
  media: boolean
  /** Lower qualities (on-demand HLS transcodes) the server can make, e.g. ['360p', 'audio']. */
  qualities: string[]
  /** The server lists a YouTube folder (Pinchflat downloads). */
  youtube: boolean
  /** The server may delete YouTube videos from disk. */
  youtubeDelete: boolean
  /** The server finds silent / idle sections to skip. */
  skips: boolean
}

export async function fetchCapabilities(signal?: AbortSignal): Promise<Capabilities> {
  const res = await request('/sync/v1/capabilities', { signal })
  const body = (await res.json()) as Partial<Capabilities>
  const qualities = Array.isArray(body.qualities) ? body.qualities.filter((q): q is string => typeof q === 'string') : []
  return {
    delete: body.delete === true,
    media: body.media === true,
    qualities,
    youtube: body.youtube === true,
    youtubeDelete: body.youtubeDelete === true,
    skips: body.skips === true,
  }
}

/** Permanently deletes the VOD (video, chat, thumbnails) via jovial-server -> Ganymede. Resolves on 204. */
export async function deleteVod(vodId: string): Promise<void> {
  await request(`/sync/v1/vods/ganymede/${encodeURIComponent(vodId)}`, { method: 'DELETE' })
}

/** Human-readable text for a failed deleteVod. */
export function deleteErrorMessage(e: unknown): string {
  if (e instanceof HttpError) {
    let code = ''
    let message = ''
    try {
      const b = JSON.parse(e.body) as { error?: string; message?: string }
      code = b.error ?? ''
      message = b.message ?? ''
    } catch {
      /* not JSON */
    }
    if (e.status === 501 || code === 'delete_not_configured') return "Deleting isn't set up on the server"
    if (code === 'ganymede_auth_failed') return "The server's Ganymede API key was rejected"
    if (e.status === 404) return 'The server could not find this video. It may already be deleted.'
    if (code === 'ganymede_error') return message ? `Ganymede failed to delete the video: ${message}` : 'Ganymede failed to delete the video'
    if (code === 'delete_failed' && message) return message
    return `Delete failed (HTTP ${e.status})`
  }
  return "Couldn't reach the server"
}

/** For pagehide / tab hidden: the server accepts POST with a text/plain JSON body. */
export function beaconProgress(key: string, body: ProgressWrite): boolean {
  try {
    const blob = new Blob([JSON.stringify(body)], { type: 'text/plain' })
    return navigator.sendBeacon(keyPath(key), blob)
  } catch {
    return false
  }
}
