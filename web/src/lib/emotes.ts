import { useEffect, useMemo, useState } from 'react'
import { fetchChatBadges, fetchChatEmotes, fetchChatUserId } from '../api/ganymede'
import { SessionExpiredError } from '../api/http'
import type { ChatComment, GanymedeBadge, GanymedeEmote, Vod } from '../api/types'
import { cacheGet, cacheSet, cacheTrim } from './idb'

export interface EmoteDef {
  id: string
  name: string
  url: string
}

export interface Catalog {
  byName: Map<string, EmoteDef>
  byId: Map<string, EmoteDef>
  /** "name/version" -> image url */
  badges: Map<string, string>
}

export const EMPTY_CATALOG: Catalog = { byName: new Map(), byId: new Map(), badges: new Map() }

const DAY = 24 * 3600_000

const https = (u: string) => (u.startsWith('//') ? `https:${u}` : u)

// ---------- 7TV / BTTV / FFZ (same endpoints the Android app uses) ----------

interface SevenTvEmote {
  id: string
  name: string
  data?: { host?: { url?: string } }
}
interface BttvEmote {
  id: string
  code: string
}
interface FfzEmote {
  id: number | string
  code: string
  images?: Record<string, string | null>
}

async function cachedJson<T>(key: string, url: string, signal: AbortSignal): Promise<T | null> {
  const hit = await cacheGet<T>(key, DAY)
  if (hit !== undefined) return hit
  try {
    const res = await fetch(url, { signal })
    if (!res.ok) return null
    const json = (await res.json()) as T
    void cacheSet(key, json)
    return json
  } catch {
    return null
  }
}

function parse7tv(emotes: SevenTvEmote[] | undefined): EmoteDef[] {
  const out: EmoteDef[] = []
  for (const e of emotes ?? []) {
    if (!e.name) continue
    const host = https(e.data?.host?.url ?? `//cdn.7tv.app/emote/${e.id}`)
    out.push({ id: e.id, name: e.name, url: `${host}/2x.webp` })
  }
  return out
}

function parseBttv(emotes: BttvEmote[] | undefined): EmoteDef[] {
  const out: EmoteDef[] = []
  for (const e of emotes ?? []) {
    if (e.id && e.code) out.push({ id: e.id, name: e.code, url: `https://cdn.betterttv.net/emote/${e.id}/2x` })
  }
  return out
}

function parseFfz(emotes: FfzEmote[] | undefined): EmoteDef[] {
  const out: EmoteDef[] = []
  for (const e of emotes ?? []) {
    const url = e.images?.['2x'] || e.images?.['1x']
    if (url && e.code) out.push({ id: String(e.id), name: e.code, url: https(url) })
  }
  return out
}

export async function fetchThirdPartyEmotes(twitchId: string | null, signal: AbortSignal): Promise<EmoteDef[]> {
  const jobs: Promise<EmoteDef[]>[] = [
    cachedJson<{ emotes?: SevenTvEmote[] }>('tp:7tv-global', 'https://7tv.io/v3/emote-sets/global', signal).then((r) => parse7tv(r?.emotes)),
    cachedJson<BttvEmote[]>('tp:bttv-global', 'https://api.betterttv.net/3/cached/emotes/global', signal).then((r) => parseBttv(r ?? [])),
    cachedJson<FfzEmote[]>('tp:ffz-global', 'https://api.betterttv.net/3/cached/frankerfacez/emotes/global', signal).then((r) => parseFfz(r ?? [])),
  ]
  if (twitchId) {
    jobs.push(
      cachedJson<{ emote_set?: { emotes?: SevenTvEmote[] } }>(`tp:7tv-${twitchId}`, `https://7tv.io/v3/users/twitch/${twitchId}`, signal).then((r) =>
        parse7tv(r?.emote_set?.emotes),
      ),
      cachedJson<{ channelEmotes?: BttvEmote[]; sharedEmotes?: BttvEmote[] }>(
        `tp:bttv-${twitchId}`,
        `https://api.betterttv.net/3/cached/users/twitch/${twitchId}`,
        signal,
      ).then((r) => [...parseBttv(r?.channelEmotes), ...parseBttv(r?.sharedEmotes)]),
      cachedJson<FfzEmote[]>(
        `tp:ffz-${twitchId}`,
        `https://api.betterttv.net/3/cached/frankerfacez/users/twitch/${twitchId}`,
        signal,
      ).then((r) => parseFfz(r ?? [])),
    )
  }
  // Order matters: later (channel) entries override earlier (global) ones with the same name.
  return (await Promise.all(jobs)).flat()
}

// ---------- Ganymede's embedded catalog (huge; cached once per VOD) ----------

interface CachedEmote {
  id: string
  name: string
  blob?: Blob
  url?: string
}

function sniffMime(b64: string): string {
  if (b64.startsWith('R0lGOD')) return 'image/gif'
  if (b64.startsWith('/9j/')) return 'image/jpeg'
  if (b64.startsWith('UklGR')) return 'image/webp'
  return 'image/png'
}

function b64ToBlob(b64: string): Blob {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: sniffMime(b64) })
}

function compactEmotes(raw: GanymedeEmote[]): CachedEmote[] {
  const out: CachedEmote[] = []
  for (const e of raw) {
    if (e.type === 'embed') {
      const b64 = e.url.startsWith('data:') ? e.url.slice(e.url.indexOf(',') + 1) : e.url
      if (b64) out.push({ id: e.id, name: e.name, blob: b64ToBlob(b64) })
    } else if (e.url) {
      out.push({ id: e.id, name: e.name, url: https(e.url.trim()) })
    }
  }
  return out
}

async function loadGanymedeEmotes(vodId: string, signal: AbortSignal): Promise<{ defs: EmoteDef[]; revoke: () => void }> {
  const key = `emotes:${vodId}`
  let cached = await cacheGet<CachedEmote[]>(key)
  if (!cached) {
    const raw = await fetchChatEmotes(vodId, signal)
    cached = compactEmotes(raw)
    await cacheSet(key, cached)
    void cacheTrim('emotes:', 8)
  }
  const urls: string[] = []
  const defs = cached.map<EmoteDef>((e) => {
    let url = e.url ?? ''
    if (e.blob) {
      url = URL.createObjectURL(e.blob)
      urls.push(url)
    }
    return { id: e.id, name: e.name, url }
  })
  return { defs, revoke: () => urls.forEach((u) => URL.revokeObjectURL(u)) }
}

async function loadBadges(vodId: string, signal: AbortSignal): Promise<Map<string, string>> {
  const key = `badges:${vodId}`
  let list = await cacheGet<[string, string][]>(key)
  if (!list) {
    const raw: GanymedeBadge[] = await fetchChatBadges(vodId, signal)
    list = raw
      .map<[string, string]>((b) => [`${b.name}/${b.version}`, b.image_url_2x || b.image_url_1x || b.image_url_4x || ''])
      .filter(([, url]) => url !== '')
    await cacheSet(key, list)
    void cacheTrim('badges:', 8)
  }
  return new Map(list)
}

/**
 * Builds the emote + badge catalog for a VOD. Small 7TV/BTTV/FFZ lists show up quickly; the huge
 * Ganymede catalog loads in the background (and from IndexedDB on later visits) and never
 * blocks the video.
 */
export function useEmotes(vod: Vod | undefined): Catalog {
  const vodId = vod?.id
  const channelTwitchId = vod?.edges?.channel?.ext_id
  const [ganymede, setGanymede] = useState<EmoteDef[]>([])
  const [third, setThird] = useState<EmoteDef[]>([])
  const [badges, setBadges] = useState<Map<string, string>>(new Map())

  useEffect(() => {
    if (!vodId) return
    const ctrl = new AbortController()
    let revoke: (() => void) | undefined
    setGanymede([])
    setThird([])
    setBadges(new Map())

    void (async () => {
      let id = channelTwitchId || null
      if (!id) {
        try {
          id = await fetchChatUserId(vodId, ctrl.signal)
        } catch {
          id = null
        }
      }
      if (ctrl.signal.aborted) return
      const defs = await fetchThirdPartyEmotes(id, ctrl.signal)
      if (!ctrl.signal.aborted) setThird(defs)
    })()

    // Let the video start first; the Ganymede catalog is large.
    const timer = window.setTimeout(() => {
      loadGanymedeEmotes(vodId, ctrl.signal)
        .then((r) => {
          if (ctrl.signal.aborted) return r.revoke()
          revoke = r.revoke
          setGanymede(r.defs)
        })
        .catch((e) => {
          if (e instanceof SessionExpiredError) return
        })
      loadBadges(vodId, ctrl.signal)
        .then((m) => !ctrl.signal.aborted && setBadges(m))
        .catch(() => {})
    }, 800)

    return () => {
      ctrl.abort()
      window.clearTimeout(timer)
      revoke?.()
    }
  }, [vodId, channelTwitchId])

  return useMemo(() => {
    const byName = new Map<string, EmoteDef>()
    const byId = new Map<string, EmoteDef>()
    // Third-party emotes take precedence over server emotes with the same name or id.
    for (const e of [...ganymede, ...third]) {
      if (e.id) byId.set(e.id, e)
      if (e.name) byName.set(e.name, e)
    }
    return { byName, byId, badges }
  }, [ganymede, third, badges])
}

// ---------- Rendering helpers ----------

export type Part = { kind: 'text'; text: string } | { kind: 'emote'; url: string; name: string }

const twitchCdn = (id: string) => `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/2.0`

export function buildParts(msg: ChatComment['message'], catalog: Catalog): Part[] {
  const parts: Part[] = []
  const pushText = (text: string) => {
    if (!text) return
    const last = parts[parts.length - 1]
    if (last?.kind === 'text') last.text += text
    else parts.push({ kind: 'text', text })
  }
  const fragments = msg.fragments?.length ? msg.fragments : [{ text: msg.body, emoticon: null }]
  for (const f of fragments) {
    if (f.emoticon) {
      const def = catalog.byId.get(f.emoticon.emoticon_id)
      parts.push({ kind: 'emote', name: f.text, url: def?.url ?? twitchCdn(f.emoticon.emoticon_id) })
      continue
    }
    for (const token of f.text.split(/(\s+)/)) {
      const def = token && !/^\s+$/.test(token) ? catalog.byName.get(token) : undefined
      if (def) parts.push({ kind: 'emote', name: token, url: def.url })
      else pushText(token)
    }
  }
  return parts
}

const FALLBACK_COLORS = ['#ff6b6b', '#4dabf7', '#69db7c', '#ffa94d', '#da77f2', '#38d9a9', '#ffd43b', '#f783ac']

/** Twitch lightens too-dark username colors on dark backgrounds; do the same. */
export function readableColor(color: string | null | undefined, seed: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color?.trim() ?? '')
  if (!m) {
    let h = 0
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
    return FALLBACK_COLORS[Math.abs(h) % FALLBACK_COLORS.length]
  }
  const n = parseInt(m[1], 16)
  let r = (n >> 16) & 255
  let g = (n >> 8) & 255
  let b = n & 255
  const lum = () => (0.299 * r + 0.587 * g + 0.114 * b) / 255
  for (let i = 0; i < 10 && lum() < 0.5; i++) {
    r = Math.round(r + (255 - r) * 0.15)
    g = Math.round(g + (255 - g) * 0.15)
    b = Math.round(b + (255 - b) * 0.15)
  }
  return `rgb(${r}, ${g}, ${b})`
}
