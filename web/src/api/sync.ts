import { HttpError, request } from './http'
import type { ProgressItem, ProgressWrite } from './types'

// The proxy strips /sync and injects the bearer token, so no Authorization header here.
const BASE = '/sync/v1/progress'

export const DEVICE = 'web'

export const vodKey = (vodId: string) => `ganymede:${vodId}`
export const vodIdFromKey = (key: string) => (key.startsWith('ganymede:') ? key.slice('ganymede:'.length) : null)

const keyPath = (key: string) => `${BASE}/${encodeURIComponent(key)}`

export async function getAllProgress(signal?: AbortSignal): Promise<ProgressItem[]> {
  const res = await request(`${BASE}?prefix=${encodeURIComponent('ganymede:')}`, { signal })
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

/** For pagehide / tab hidden: the server accepts POST with a text/plain JSON body. */
export function beaconProgress(key: string, body: ProgressWrite): boolean {
  try {
    const blob = new Blob([JSON.stringify(body)], { type: 'text/plain' })
    return navigator.sendBeacon(keyPath(key), blob)
  } catch {
    return false
  }
}
