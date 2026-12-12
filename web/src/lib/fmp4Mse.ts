import { HttpError, SessionExpiredError, request } from '../api/http'

/**
 * Feeds a <video> from a fragmented MP4 through Media Source Extensions, using the file's `sidx`
 * index to fetch exactly the fragments needed. This makes seeking instant in browsers (Firefox)
 * that ignore `sidx` and otherwise read every fragment up to the seek target.
 *
 * Falls back to plain `video.src = url` whenever MSE can't be used (no MediaSource, no sidx,
 * unsupported codec, server without Range support, parse problems).
 */

// ---- tunables --------------------------------------------------------------------------------
export const BUFFER_AHEAD_SEC = 60
export const BUFFER_BEHIND_SEC = 90
const BATCH_BYTES = 8 * 1024 * 1024
/** Smaller first request after a seek so playback resumes after one short round trip. */
const FIRST_BATCH_BYTES = 2 * 1024 * 1024
const HEAD_BYTES = 2 * 1024 * 1024
const MAX_HEAD_BYTES = 64 * 1024 * 1024
const RETRIES = 3
const BACKOFF_MS = [400, 1200]
const POLL_MS = 250
/** Tolerance when deciding whether a fragment is already covered by `buffered`. */
const COVER_EPS = 0.3

export interface AttachOptions {
  /** Force the plain `video.src = url` path (e.g. for URLs without a patched header). */
  forceNative?: boolean
  /** Fatal error after retries (network, session expired, decode). */
  onError?: (err: Error) => void
  /** Called once the playback path has been chosen. */
  onMode?: (mode: 'mse' | 'native') => void
  bufferAheadSec?: number
  bufferBehindSec?: number
}

export interface Fmp4Handle {
  /** 'pending' until the head of the file has been parsed. */
  readonly mode: 'pending' | 'mse' | 'native'
  /** Resolves once the path is chosen. */
  readonly ready: Promise<'mse' | 'native'>
  destroy(): void
}

interface Fragment {
  t0: number
  t1: number
  /** Byte range [start, end) of moof+mdat in the file. */
  start: number
  end: number
}

class NativeFallback extends Error {}

// ---- box parsing -----------------------------------------------------------------------------
interface Box {
  type: string
  offset: number
  size: number
  header: number
  /** True when the declared size runs past the bytes we have. */
  truncated: boolean
}

const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])

function readBoxes(buf: Uint8Array, start: number, end: number): Box[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const out: Box[] = []
  let o = start
  while (o + 8 <= end) {
    let size = dv.getUint32(o)
    const type = fourcc(buf, o + 4)
    let header = 8
    if (size === 1) {
      if (o + 16 > end) break
      size = Number(dv.getBigUint64(o + 8))
      header = 16
    } else if (size === 0) {
      size = end - o
    }
    if (size < header) throw new NativeFallback('bad box size')
    out.push({ type, offset: o, size, header, truncated: o + size > end })
    o += size
  }
  return out
}

interface SidxInfo {
  referenceId: number
  timescale: number
  boxEnd: number
  firstOffset: number
  ept: number
  refs: { size: number; duration: number; hier: boolean }[]
}

function parseSidx(buf: Uint8Array, box: Box): SidxInfo {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let p = box.offset + box.header
  const version = buf[p]
  p += 4
  const referenceId = dv.getUint32(p)
  const timescale = dv.getUint32(p + 4)
  p += 8
  let ept: number
  let firstOffset: number
  if (version === 0) {
    ept = dv.getUint32(p)
    firstOffset = dv.getUint32(p + 4)
    p += 8
  } else {
    ept = Number(dv.getBigUint64(p))
    firstOffset = Number(dv.getBigUint64(p + 8))
    p += 16
  }
  const count = dv.getUint16(p + 2)
  p += 4
  const refs: SidxInfo['refs'] = []
  for (let i = 0; i < count; i++, p += 12) {
    const w = dv.getUint32(p)
    refs.push({ hier: (w >>> 31) === 1, size: w & 0x7fffffff, duration: dv.getUint32(p + 4) })
  }
  return { referenceId, timescale, boxEnd: box.offset + box.size, firstOffset, ept, refs }
}

function buildTable(s: SidxInfo): Fragment[] {
  if (!s.timescale || !s.refs.length || s.refs.some((r) => r.hier)) throw new NativeFallback('unsupported sidx')
  const out: Fragment[] = []
  let byte = s.boxEnd + s.firstOffset
  let ticks = s.ept
  for (const r of s.refs) {
    out.push({ t0: ticks / s.timescale, t1: (ticks + r.duration) / s.timescale, start: byte, end: byte + r.size })
    byte += r.size
    ticks += r.duration
  }
  return out
}

interface TrackInfo {
  id: number
  kind: string
  codec: string | null
}

const hex = (n: number) => n.toString(16).toUpperCase()

function hevcCodec(entry: string, c: Uint8Array): string {
  // hvcC: ver, [space(2) tier(1) profile(5)], compat(4), constraint(6), level
  const space = ['', 'A', 'B', 'C'][c[1] >> 6]
  const profile = c[1] & 31
  const tier = (c[1] >> 5) & 1 ? 'H' : 'L'
  let compat = 0
  for (let i = 0; i < 32; i++) if ((((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> i) & 1) compat |= 1 << (31 - i)
  const cons = Array.from(c.subarray(6, 12))
  while (cons.length > 1 && cons[cons.length - 1] === 0) cons.pop()
  return `${entry}.${space}${profile}.${hex(compat >>> 0)}.${tier}${c[12]}.${cons.map(hex).join('.')}`
}

function mp4aCodec(esds: Uint8Array): string {
  // esds: fullbox(4) then descriptors [tag, len(varint), ...]
  const readLen = (o: number): [number, number] => {
    let len = 0
    for (let i = 0; i < 4; i++) {
      const b = esds[o++]
      len = (len << 7) | (b & 0x7f)
      if (!(b & 0x80)) break
    }
    return [len, o]
  }
  try {
    let o = 4
    if (esds[o] !== 0x03) return 'mp4a.40.2'
    let [, p] = readLen(o + 1)
    const flags = esds[p + 2]
    p += 3
    if (flags & 0x80) p += 2
    if (flags & 0x40) p += 1 + esds[p]
    if (flags & 0x20) p += 2
    if (esds[p] !== 0x04) return 'mp4a.40.2'
    ;[, p] = readLen(p + 1)
    const oti = esds[p]
    p += 13
    if (oti === 0x6b) return 'mp3'
    if (oti !== 0x40) return `mp4a.${hex(oti).padStart(2, '0')}`
    if (esds[p] === 0x05) {
      ;[, p] = readLen(p + 1)
      let aot = esds[p] >> 3
      if (aot === 31) aot = 32 + (((esds[p] & 7) << 3) | (esds[p + 1] >> 5))
      if (aot > 0) return `mp4a.40.${aot}`
    }
  } catch {
    /* fall through */
  }
  return 'mp4a.40.2'
}

function parseTracks(buf: Uint8Array, moov: Box): TrackInfo[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const kids = (b: Box) => readBoxes(buf, b.offset + b.header, b.offset + b.size)
  const find = (b: Box, t: string) => kids(b).find((k) => k.type === t)
  const tracks: TrackInfo[] = []
  for (const trak of kids(moov).filter((k) => k.type === 'trak')) {
    const tkhd = find(trak, 'tkhd')
    const mdia = find(trak, 'mdia')
    if (!tkhd || !mdia) continue
    const v = buf[tkhd.offset + tkhd.header]
    const id = dv.getUint32(tkhd.offset + tkhd.header + (v === 1 ? 20 : 12))
    const hdlr = find(mdia, 'hdlr')
    const kind = hdlr ? fourcc(buf, hdlr.offset + hdlr.header + 8) : ''
    const stbl = (() => {
      const minf = find(mdia, 'minf')
      return minf && find(minf, 'stbl')
    })()
    const stsd = stbl && find(stbl, 'stsd')
    let codec: string | null = null
    if (stsd) {
      const entry = readBoxes(buf, stsd.offset + stsd.header + 8, stsd.offset + stsd.size)[0]
      if (entry) {
        const body = entry.offset + entry.header
        if (kind === 'vide') {
          const sub = readBoxes(buf, body + 78, entry.offset + entry.size)
          const avcC = sub.find((s) => s.type === 'avcC')
          const hvcC = sub.find((s) => s.type === 'hvcC')
          if ((entry.type === 'avc1' || entry.type === 'avc3') && avcC) {
            const o = avcC.offset + avcC.header
            codec = `${entry.type}.${[buf[o + 1], buf[o + 2], buf[o + 3]].map((n) => n.toString(16).padStart(2, '0')).join('')}`
          } else if ((entry.type === 'hvc1' || entry.type === 'hev1') && hvcC) {
            const o = hvcC.offset + hvcC.header
            codec = hevcCodec(entry.type, buf.subarray(o, o + 13))
          }
        } else if (kind === 'soun') {
          if (entry.type === 'mp4a') {
            const esds = readBoxes(buf, body + 28, entry.offset + entry.size).find((s) => s.type === 'esds')
            codec = esds ? mp4aCodec(buf.subarray(esds.offset + esds.header, esds.offset + esds.size)) : 'mp4a.40.2'
          } else if (entry.type === 'Opus') codec = 'opus'
          else if (entry.type === 'fLaC') codec = 'flac'
        }
      }
    }
    tracks.push({ id, kind, codec })
  }
  return tracks
}

interface Parsed {
  init: Uint8Array
  frags: Fragment[]
  mime: string
}

/** Returns null while more bytes are needed (`need` = minimum total length), throws NativeFallback if unusable. */
function parseHead(buf: Uint8Array): Parsed | { need: number } {
  const boxes = readBoxes(buf, 0, buf.length)
  const firstMoofIdx = boxes.findIndex((b) => b.type === 'moof')
  const top = firstMoofIdx < 0 ? boxes : boxes.slice(0, firstMoofIdx)
  const last = top[top.length - 1]
  if (last?.truncated) return { need: last.offset + last.size }
  if (firstMoofIdx < 0) return { need: buf.length * 2 }
  const ftyp = top.find((b) => b.type === 'ftyp')
  const moov = top.find((b) => b.type === 'moov')
  if (!ftyp || !moov) throw new NativeFallback('no ftyp/moov')
  const sidxs = top.filter((b) => b.type === 'sidx').map((b) => parseSidx(buf, b))
  if (!sidxs.length) throw new NativeFallback('no sidx')
  const tracks = parseTracks(buf, moov)
  const video = tracks.find((t) => t.kind === 'vide')
  const audio = tracks.find((t) => t.kind === 'soun')
  if (!video?.codec || (audio && !audio.codec)) throw new NativeFallback('unsupported codec')
  const sidx =
    sidxs.find((s) => s.referenceId === video.id && s.refs.length) ??
    sidxs.reduce((a, b) => (b.refs.length > a.refs.length ? b : a))
  const frags = buildTable(sidx)
  if (frags[0].start !== boxes[firstMoofIdx].offset) throw new NativeFallback('sidx does not land on first moof')
  const codecs = [video.codec, audio?.codec].filter(Boolean).join(', ')
  const init = new Uint8Array(ftyp.size + moov.size)
  init.set(buf.subarray(ftyp.offset, ftyp.offset + ftyp.size), 0)
  init.set(buf.subarray(moov.offset, moov.offset + moov.size), ftyp.size)
  if (ftyp.offset + ftyp.size !== moov.offset) {
    // Unusual (something between ftyp and moov); the copy above is still valid.
  }
  return { init, frags, mime: `video/mp4; codecs="${codecs}"` }
}

// ---- helpers ---------------------------------------------------------------------------------
const isAbort = (e: unknown) => (e instanceof DOMException && e.name === 'AbortError') || (e as Error)?.name === 'AbortError'
const isQuota = (e: unknown) => e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22)

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(t)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchRange(url: string, start: number, endIncl: number, signal: AbortSignal): Promise<Response> {
  const res = await request(url, { headers: { Range: `bytes=${start}-${endIncl}` }, signal })
  if (res.status !== 206) {
    void res.body?.cancel().catch(() => {})
    throw new NativeFallback(`server answered ${res.status} to a Range request`)
  }
  return res
}

function retryable(e: unknown): boolean {
  if (isAbort(e) || e instanceof SessionExpiredError || e instanceof NativeFallback) return false
  if (e instanceof HttpError) return e.status >= 500 || e.status === 408 || e.status === 429
  return true
}

/** Accumulates streamed chunks and hands out exact-size slices. */
class ByteQueue {
  private chunks: Uint8Array[] = []
  length = 0
  push(c: Uint8Array) {
    this.chunks.push(c)
    this.length += c.length
  }
  take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let o = 0
    while (o < n) {
      const c = this.chunks[0]
      const k = Math.min(c.length, n - o)
      out.set(c.subarray(0, k), o)
      o += k
      if (k === c.length) this.chunks.shift()
      else this.chunks[0] = c.subarray(k)
    }
    this.length -= n
    return out
  }
}

// ---- the player ------------------------------------------------------------------------------
class MseFeeder {
  private ms!: MediaSource
  private sb!: SourceBuffer
  private objectUrl = ''
  private gen = 0
  private ctrl = new AbortController()
  private nextIdx = 0
  private running = false
  private alive = true
  private frags: Fragment[] = []
  private opened = false
  private readonly ahead: number
  private readonly behind: number

  constructor(
    private video: HTMLVideoElement,
    private url: string,
    private opts: AttachOptions,
    private parsed: Parsed,
    private MS: typeof MediaSource,
  ) {
    this.ahead = opts.bufferAheadSec ?? BUFFER_AHEAD_SEC
    this.behind = opts.bufferBehindSec ?? BUFFER_BEHIND_SEC
    this.frags = parsed.frags
  }

  start(): void {
    const ms = new this.MS()
    this.ms = ms
    this.objectUrl = URL.createObjectURL(ms)
    if ('disableRemotePlayback' in this.video) this.video.disableRemotePlayback = true
    ms.addEventListener('sourceopen', this.onSourceOpen, { once: true })
    this.video.addEventListener('seeking', this.onSeeking)
    this.video.src = this.objectUrl
  }

  private onSourceOpen = () => {
    if (!this.alive) return
    try {
      const sb = this.ms.addSourceBuffer(this.parsed.mime)
      sb.mode = 'segments'
      this.sb = sb
      this.ms.duration = this.frags[this.frags.length - 1].t1
      this.opened = true
      this.gen++
      const gen = this.gen
      void this.guard(gen, async () => {
        await this.appendRaw(this.parsed.init, gen)
        // loadedmetadata listeners (resume / ?t=) may move currentTime; give them a tick first.
        await new Promise<void>((r) => {
          if (this.video.readyState >= 1) return r()
          this.video.addEventListener('loadedmetadata', () => r(), { once: true })
        })
        await sleep(0)
        if (this.gen === gen) await this.run(gen, this.video.currentTime)
      })
    } catch (e) {
      this.fail(e)
    }
  }

  private onSeeking = () => {
    if (!this.opened || !this.alive) return
    const t = this.video.currentTime
    // Already fetching exactly what this seek needs (e.g. a seek inside the buffered range)?
    if (this.running && this.nextNeeded(t) === this.nextIdx) return
    this.restart(t)
  }

  private restart(t: number) {
    this.ctrl.abort()
    this.ctrl = new AbortController()
    const gen = ++this.gen
    void this.guard(gen, () => this.run(gen, t))
  }

  private async guard(gen: number, fn: () => Promise<void>) {
    try {
      await fn()
    } catch (e) {
      if (isAbort(e) || gen !== this.gen || !this.alive) return
      this.fail(e)
    }
  }

  private fail(e: unknown) {
    const err = e instanceof Error ? e : new Error(String(e))
    this.opts.onError?.(err)
  }

  private current = (gen: number) => this.alive && gen === this.gen

  // -- buffered bookkeeping
  private covered(f: Fragment): boolean {
    const b = this.sb.buffered
    for (let i = 0; i < b.length; i++) if (b.start(i) <= f.t0 + COVER_EPS && b.end(i) >= f.t1 - COVER_EPS) return true
    return false
  }

  private idxAt(t: number): number {
    let lo = 0
    let hi = this.frags.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.frags[mid].t0 <= t) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /** First fragment at/after the one containing `t` that is not already buffered. */
  private nextNeeded(t: number): number {
    let i = this.idxAt(Math.max(0, t))
    while (i < this.frags.length && this.covered(this.frags[i])) i++
    return i
  }

  // -- SourceBuffer plumbing
  private async waitIdle() {
    while (this.alive && this.sb.updating) {
      await new Promise<void>((resolve) => this.sb.addEventListener('updateend', () => resolve(), { once: true }))
    }
  }

  private async opDone(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        this.sb.removeEventListener('updateend', done)
        this.sb.removeEventListener('error', err)
        resolve()
      }
      const err = () => {
        this.sb.removeEventListener('updateend', done)
        this.sb.removeEventListener('error', err)
        reject(new Error('SourceBuffer error while appending (media could not be decoded)'))
      }
      this.sb.addEventListener('updateend', done)
      this.sb.addEventListener('error', err)
    })
  }

  private async removeRange(a: number, b: number) {
    if (!this.alive || b <= a) return
    await this.waitIdle()
    if (!this.alive || this.ms.readyState === 'closed') return
    try {
      this.sb.remove(a, b)
    } catch {
      return
    }
    await this.opDone().catch(() => {})
  }

  private async evictBehind(keepFrom = this.behind) {
    const b = this.sb.buffered
    const cutoff = this.video.currentTime - keepFrom
    if (b.length && b.start(0) < cutoff - 1) await this.removeRange(0, cutoff)
  }

  private async evictHard() {
    const cur = this.video.currentTime
    await this.removeRange(0, Math.max(0, cur - 10))
    await this.removeRange(cur + this.ahead, Infinity)
  }

  private async appendRaw(data: Uint8Array, gen: number): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt++) {
      await this.waitIdle()
      if (!this.current(gen)) return false
      try {
        this.sb.appendBuffer(data as BufferSource)
      } catch (e) {
        if (!isQuota(e) || attempt === 3) throw e
        if (attempt === 2) {
          const cur = this.video.currentTime
          await this.removeRange(0, Math.max(0, cur - 2))
          await this.removeRange(cur + 30, Infinity)
        } else await this.evictHard()
        continue
      }
      await this.opDone()
      this.video.dispatchEvent(new Event('progress'))
      return true
    }
    return false
  }

  // -- loading
  private async run(gen: number, target: number) {
    if (!this.current(gen)) return
    this.running = true
    try {
      const n = this.frags.length
      let idx = this.nextNeeded(target)
      let first = true
      while (this.current(gen)) {
        this.nextIdx = idx
        await this.evictBehind()
        if (!this.current(gen)) return
        if (idx >= n) {
          await this.waitIdle()
          if (this.current(gen) && this.ms.readyState === 'open') this.ms.endOfStream()
          return
        }
        if (this.frags[idx].t0 - this.video.currentTime > this.ahead) {
          await sleep(POLL_MS, this.ctrl.signal)
          continue
        }
        const limit = first ? FIRST_BATCH_BYTES : BATCH_BYTES
        let to = idx
        let bytes = this.frags[idx].end - this.frags[idx].start
        while (to + 1 < n) {
          const nx = this.frags[to + 1]
          if (nx.start !== this.frags[to].end || bytes + (nx.end - nx.start) > limit) break
          to++
          bytes += nx.end - nx.start
        }
        first = false
        const done = await this.fetchAndAppend(gen, idx, to)
        if (!done) return
        idx = to + 1
      }
    } finally {
      if (gen === this.gen) this.running = false
    }
  }

  /** Streams fragments idx..to and appends each one as soon as it is complete. False if superseded. */
  private async fetchAndAppend(gen: number, from: number, to: number): Promise<boolean> {
    const signal = this.ctrl.signal
    let idx = from
    let failures = 0
    while (idx <= to) {
      if (!this.current(gen)) return false
      try {
        const res = await fetchRange(this.url, this.frags[idx].start, this.frags[to].end - 1, signal)
        const reader = res.body!.getReader()
        const q = new ByteQueue()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (value) q.push(value)
            while (idx <= to && q.length >= this.frags[idx].end - this.frags[idx].start) {
              const f = this.frags[idx]
              const data = q.take(f.end - f.start)
              if (fourcc(data, 4) !== 'moof') throw new NativeFallback('fragment does not start with moof')
              if (!(await this.appendRaw(data, gen))) return false
              idx++
              this.nextIdx = idx
              failures = 0
            }
            if (done) break
          }
        } finally {
          void reader.cancel().catch(() => {})
        }
        if (idx <= to) throw new Error('response ended early')
      } catch (e) {
        if (!this.current(gen) || isAbort(e)) return false
        if (!retryable(e) || ++failures >= RETRIES) throw e
        await sleep(BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)], signal)
      }
    }
    return true
  }

  destroy() {
    if (!this.alive) return
    this.alive = false
    this.gen++
    this.ctrl.abort()
    this.video.removeEventListener('seeking', this.onSeeking)
    this.ms.removeEventListener('sourceopen', this.onSourceOpen)
    try {
      if (this.video.src === this.objectUrl) {
        this.video.removeAttribute('src')
        this.video.load()
      }
    } catch {
      /* ignore */
    }
    try {
      if (this.sb && this.ms.readyState === 'open') this.ms.removeSourceBuffer(this.sb)
    } catch {
      /* ignore */
    }
    URL.revokeObjectURL(this.objectUrl)
  }
}

async function readHead(url: string, signal: AbortSignal): Promise<Parsed> {
  let want = HEAD_BYTES
  for (;;) {
    const res = await fetchRange(url, 0, want - 1, signal)
    const buf = new Uint8Array(await res.arrayBuffer())
    const r = parseHead(buf)
    if ('init' in r) return r
    if (buf.length < want) throw new NativeFallback('file ended before first moof')
    want = Math.max(want * 2, r.need + 4096)
    if (want > MAX_HEAD_BYTES) throw new NativeFallback('head too large')
  }
}

/**
 * Attach `url` (a fragmented MP4 with sidx) to `video`. Never throws; unsupported cases fall back to
 * native playback. Call `destroy()` when the element is going away or the source changes.
 */
export function attachFragmentedMp4(video: HTMLVideoElement, url: string, opts: AttachOptions = {}): Fmp4Handle {
  let mode: 'pending' | 'mse' | 'native' = 'pending'
  let feeder: MseFeeder | null = null
  let destroyed = false
  const ctrl = new AbortController()

  const goNative = () => {
    mode = 'native'
    video.src = url
    opts.onMode?.('native')
    return 'native' as const
  }

  const ready = (async (): Promise<'mse' | 'native'> => {
    const MS: typeof MediaSource | undefined =
      (window as unknown as { MediaSource?: typeof MediaSource }).MediaSource ??
      (window as unknown as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource
    if (opts.forceNative || !MS) return goNative()
    try {
      const parsed = await readHead(url, ctrl.signal)
      if (destroyed) return 'native'
      if (!MS.isTypeSupported(parsed.mime)) throw new NativeFallback(`unsupported type ${parsed.mime}`)
      feeder = new MseFeeder(video, url, opts, parsed, MS)
      mode = 'mse'
      feeder.start()
      opts.onMode?.('mse')
      return 'mse'
    } catch (e) {
      if (destroyed || isAbort(e)) return 'native'
      if (e instanceof SessionExpiredError) {
        opts.onError?.(e)
        return 'native'
      }
      if (!(e instanceof NativeFallback)) console.warn('[fmp4Mse] falling back to native playback:', e)
      else console.info('[fmp4Mse] native playback:', e.message)
      return goNative()
    }
  })()

  return {
    get mode() {
      return mode
    },
    ready,
    destroy() {
      if (destroyed) return
      destroyed = true
      ctrl.abort()
      feeder?.destroy()
      if (mode === 'native') {
        video.removeAttribute('src')
        video.load()
      }
    },
  }
}
