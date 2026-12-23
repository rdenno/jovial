import type { Context } from "hono";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { patchMp4Header } from "./mp4.js";

const HEAD_READ = 4 * 1024 * 1024;
const CACHE_MAX = 64;
const CHUNK = 256 * 1024;
/** Part of the ETag: raise it when patchMp4Header() changes, so browsers drop headers they have cached. */
const PATCH_VERSION = 2;

const TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".opus": "audio/ogg",
  ".json": "application/json",
  ".vtt": "text/vtt",
  ".txt": "text/plain; charset=utf-8",
};

/** Maps the part of the URL path after the route prefix to an absolute path inside root, or null. */
export function resolveMediaPath(root: string, rawRest: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(rawRest);
  } catch {
    return null;
  }
  if (!rel || rel.includes("\0") || rel.includes("\\")) return null;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return null;
  if (process.platform === "win32" && rel.includes(":")) return null;
  if (rel.split("/").some((s) => s === "..")) return null;
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  if (full === base || !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return null;
  return full;
}

type Range = { start: number; end: number } | "unsatisfiable" | null;

/** Parses a single-range Range header. null means "ignore the header and send everything". */
export function parseRange(header: string | undefined, size: number): Range {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n)) return null;
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start)) return null;
  let end = m[2] === "" ? size - 1 : Number(m[2]);
  if (!Number.isSafeInteger(end)) return null;
  if (m[2] !== "" && end < start) return null;
  if (start >= size) return "unsatisfiable";
  end = Math.min(end, size - 1);
  return { start, end };
}

export interface MediaFile {
  /** Absolute path with symlinks resolved, inside the media root. */
  file: string;
  size: number;
  mtimeMs: number;
}

/**
 * Finds the regular file at `rawRest` (URL-encoded, relative) under `root`. Symlinks are resolved so
 * a link inside the root cannot point outside it. "invalid": the path itself is not allowed;
 * "missing": no regular file there (or it resolves outside the root).
 */
export async function statMediaFile(root: string, rawRest: string): Promise<MediaFile | "invalid" | "missing"> {
  const full = resolveMediaPath(root, rawRest);
  if (!full) return "invalid";
  try {
    const realRoot = await realpath(path.resolve(root));
    const file = await realpath(full);
    if (!file.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep)) return "missing";
    const st = await stat(file);
    if (!st.isFile()) return "missing";
    return { file, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return "missing";
  }
}

export class Lru<V> {
  private m = new Map<string, V>();
  constructor(private max: number) {}
  get(k: string): V | undefined {
    const v = this.m.get(k);
    if (v === undefined) return undefined;
    this.m.delete(k);
    this.m.set(k, v);
    return v;
  }
  set(k: string, v: V) {
    this.m.delete(k);
    this.m.set(k, v);
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }
}

export async function readHead(file: string, size: number): Promise<Buffer> {
  const fh = await open(file, "r");
  try {
    const len = Math.min(size, HEAD_READ);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return buf.subarray(0, got);
  } finally {
    await fh.close();
  }
}

async function* body(file: string, patched: Buffer | null, start: number, end: number): AsyncGenerator<Uint8Array> {
  let from = start;
  if (patched && from < patched.length) {
    const to = Math.min(end + 1, patched.length);
    yield patched.subarray(from, to);
    from = to;
  }
  if (from > end) return;
  const rs = createReadStream(file, { start: from, end, highWaterMark: CHUNK });
  try {
    for await (const chunk of rs) yield chunk as Buffer;
  } finally {
    rs.destroy(); // client abort (generator return) or error: always release the fd
  }
}

export function createMediaHandler(mediaRoot: string | undefined, prefix = "/v1/media/ganymede/") {
  const cache = new Lru<Buffer | null>(CACHE_MAX);
  const notFound = (c: Context) => c.json({ error: "not_found" }, 404);

  const patchedHeader = async (file: string, size: number, mtimeMs: number): Promise<Buffer | null> => {
    const key = `${file}|${size}|${mtimeMs}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let result: Buffer | null = null;
    try {
      result = patchMp4Header(await readHead(file, size))?.bytes ?? null;
    } catch {
      result = null;
    }
    cache.set(key, result);
    return result;
  };

  return async (c: Context): Promise<Response> => {
    if (!mediaRoot) return notFound(c);
    const pathname = new URL(c.req.url).pathname;
    if (!pathname.startsWith(prefix)) return notFound(c);
    const found = await statMediaFile(mediaRoot, pathname.slice(prefix.length));
    if (found === "invalid") return c.json({ error: "invalid_path" }, 400);
    if (found === "missing") return notFound(c);
    const { file, size, mtimeMs } = found;

    const etag = `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}-${PATCH_VERSION}"`;
    const lastModified = new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();
    const headers: Record<string, string> = {
      "Content-Type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
      ETag: etag,
      "Last-Modified": lastModified,
      "X-Content-Type-Options": "nosniff",
    };

    let range = parseRange(c.req.header("Range"), size);
    const ifRange = c.req.header("If-Range");
    if (range && ifRange) {
      const v = ifRange.trim();
      const ok = v.startsWith('"') || v.startsWith("W/") ? v === etag : v === lastModified;
      if (!ok) range = null;
    }
    if (range === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }

    const status = range ? 206 : 200;
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const length = size === 0 ? 0 : end - start + 1;
    headers["Content-Length"] = String(length);
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;

    if (c.req.raw.method === "HEAD" || length === 0) return new Response(null, { status, headers });

    const patched = file.toLowerCase().endsWith(".mp4") && start < HEAD_READ ? await patchedHeader(file, size, mtimeMs) : null;
    return new Response(Readable.toWeb(Readable.from(body(file, patched, start, end), { objectMode: false })) as ReadableStream, { status, headers });
  };
}
