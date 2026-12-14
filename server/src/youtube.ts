// YouTube library: indexes the files a downloader such as Pinchflat (yt-dlp) leaves in YOUTUBE_ROOT.
// Every `<base>.info.json` with a media file of the same base name next to it is one video. The folder
// layout does not matter. Only the fields clients need are stored, in the SQLite table youtube_videos.
import type { DatabaseSync } from "node:sqlite";
import { readdir, readFile, stat, unlink, rmdir, appendFile, access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { statMediaFile } from "./media.js";

export const YT_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const MEDIA_EXTS = [".mp4", ".m4v", ".mkv", ".webm", ".mov", ".m4a", ".mp3", ".opus"];
/** File in the root listing the ids of videos deleted through the API, one per line. */
export const DELETED_LIST = ".jovial-deleted.txt";
const THUMB_EXTS = [".jpg", ".jpeg", ".webp", ".png"];
const INFO_SUFFIX = ".info.json";

/** A delete that could not remove a file: `code` is the errno code (EACCES, EPERM, EROFS...). */
export class YoutubeDeleteError extends Error {
  constructor(
    readonly code: string,
    /** Path relative to the root that could not be changed ("" = the root itself). */
    readonly relPath: string,
    message: string,
  ) {
    super(message);
    this.name = "YoutubeDeleteError";
  }
}

const errnoOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "UNKNOWN";

/** Readable reason for a failed file change in the YouTube folder. */
export function describeFsError(code: string, relPath: string): string {
  const where = relPath ? `"${relPath}"` : "the YouTube folder";
  const uid = typeof process.getuid === "function" ? ` (uid ${process.getuid()}, gid ${process.getgid?.()})` : "";
  if (code === "EACCES" || code === "EPERM") {
    return `jovial-server${uid} is not allowed to change ${where}: the downloader's files belong to another user. Give jovial-server write access to YOUTUBE_ROOT (see the server README).`;
  }
  if (code === "EROFS") return `YOUTUBE_ROOT is mounted read-only; remove ":ro" from its volume to allow deleting.`;
  if (code === "EBUSY") return `${where} is in use; try again later.`;
  return `Could not change ${where} (${code}).`;
}

/**
 * Checks that this process may create/append the deleted-ids list and remove entries in `dirs`
 * (deleting a file needs write + search permission on its directory). Throws YoutubeDeleteError.
 */
async function checkWritable(absRoot: string, dirs: string[]) {
  const W = fsConstants.W_OK | fsConstants.X_OK;
  const list = path.join(absRoot, DELETED_LIST);
  const checks: [string, number][] = [[absRoot, W], ...dirs.map((d): [string, number] => [d, W])];
  for (const [p, mode] of checks) {
    try {
      await access(p, mode);
    } catch (e) {
      const rel = path.relative(absRoot, p).split(path.sep).join("/");
      throw new YoutubeDeleteError(errnoOf(e), rel, describeFsError(errnoOf(e), rel));
    }
  }
  try {
    await access(list, fsConstants.W_OK);
  } catch (e) {
    if (errnoOf(e) !== "ENOENT") throw new YoutubeDeleteError(errnoOf(e), DELETED_LIST, describeFsError(errnoOf(e), DELETED_LIST));
  }
}

/** Whether this process can write in `root` (for a startup warning). null = fine, else the reason. */
export async function youtubeRootWritable(root: string): Promise<string | null> {
  try {
    await access(path.resolve(root), fsConstants.W_OK | fsConstants.X_OK);
    return null;
  } catch (e) {
    return describeFsError(errnoOf(e), "");
  }
}

export interface YoutubeVideo {
  id: string;
  title: string;
  description: string;
  channelId: string;
  channel: string;
  publishedAt: number;
  uploadDate: string;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  viewCount: number | null;
  wasLive: boolean;
  chapters: { start: number; end: number; title: string }[];
  mediaPath: string;
  thumbPath: string | null;
}

export interface YoutubeChannel {
  id: string;
  name: string;
  videoCount: number;
  latestPublishedAt: number;
}

interface Row {
  id: string;
  channel_id: string;
  channel: string;
  title: string;
  description: string;
  upload_date: string;
  published_at: number;
  duration_sec: number | null;
  width: number | null;
  height: number | null;
  view_count: number | null;
  was_live: number;
  chapters_json: string;
  media_path: string;
  thumb_path: string | null;
  size: number;
  mtime_ms: number;
  info_mtime_ms: number;
}

/** URL-path-encodes each segment of a relative path. */
const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

const toVideo = (r: Row): YoutubeVideo => {
  let chapters: YoutubeVideo["chapters"] = [];
  try {
    chapters = JSON.parse(r.chapters_json);
  } catch {
    chapters = [];
  }
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    channelId: r.channel_id,
    channel: r.channel,
    publishedAt: r.published_at,
    uploadDate: r.upload_date,
    durationSec: r.duration_sec,
    width: r.width,
    height: r.height,
    viewCount: r.view_count,
    wasLive: r.was_live === 1,
    chapters,
    mediaPath: encodePath(r.media_path),
    thumbPath: r.thumb_path ? encodePath(r.thumb_path) : null,
  };
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};

/** Fields we keep from a parsed info.json, or null when it is not usable. */
export function parseInfo(raw: unknown): Omit<Row, "media_path" | "thumb_path" | "size" | "mtime_ms" | "info_mtime_ms"> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const j = raw as Record<string, unknown>;
  const id = str(j.id);
  if (!YT_ID_RE.test(id)) return null;
  const channel = str(j.channel) || str(j.uploader);
  const channelId = str(j.channel_id) || str(j.uploader_id) || channel || "unknown";
  const ts = num(j.timestamp);
  let uploadDate = "";
  const ud = /^(\d{4})(\d{2})(\d{2})$/.exec(str(j.upload_date));
  if (ud) uploadDate = `${ud[1]}-${ud[2]}-${ud[3]}`;
  else if (ts !== null) uploadDate = new Date(ts * 1000).toISOString().slice(0, 10);
  let publishedAt = ts !== null ? Math.round(ts * 1000) : uploadDate ? Date.parse(`${uploadDate}T00:00:00Z`) : NaN;
  if (!Number.isFinite(publishedAt)) publishedAt = 0;
  const chapters: YoutubeVideo["chapters"] = [];
  if (Array.isArray(j.chapters)) {
    for (const c of j.chapters) {
      const o = c as Record<string, unknown> | null;
      const start = num(o?.start_time);
      const end = num(o?.end_time);
      if (o && start !== null && end !== null) chapters.push({ start, end, title: str(o.title) });
    }
  }
  const live = j.was_live === true || j.live_status === "was_live" || j.live_status === "is_live";
  return {
    id,
    channel_id: channelId,
    channel,
    title: str(j.title) || id,
    description: str(j.description),
    upload_date: uploadDate,
    published_at: publishedAt,
    duration_sec: num(j.duration),
    width: int(j.width),
    height: int(j.height),
    view_count: int(j.view_count),
    was_live: live ? 1 : 0,
    chapters_json: JSON.stringify(chapters),
  };
}

interface Found {
  dir: string; // absolute
  files: Set<string>;
}

/** All directories under root with their file names. `complete` is false when something could not be read. */
async function walk(root: string): Promise<{ dirs: Found[]; complete: boolean } | null> {
  const dirs: Found[] = [];
  let complete = true;
  const visit = async (dir: string, isRoot: boolean): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      if (!isRoot) complete = false;
      return false;
    }
    const files = new Set<string>();
    for (const e of entries) {
      if (e.isDirectory()) await visit(path.join(dir, e.name), false);
      else if (e.isFile()) files.add(e.name);
    }
    dirs.push({ dir, files });
    return true;
  };
  if (!(await visit(root, true))) return null;
  return { dirs, complete };
}

export interface ScanSummary {
  found: number;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  skipped: number;
  ms: number;
}

export function createYoutubeIndex(db: DatabaseSync, root: string, log: (line: string) => void = console.log) {
  const absRoot = path.resolve(root);
  const selectAll = db.prepare("SELECT id, media_path, size, mtime_ms, info_mtime_ms FROM youtube_videos");
  const upsert = db.prepare(`INSERT INTO youtube_videos(id, channel_id, channel, title, description, upload_date, published_at,
      duration_sec, width, height, view_count, was_live, chapters_json, media_path, thumb_path, size, mtime_ms, info_mtime_ms, scanned_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      channel_id = excluded.channel_id, channel = excluded.channel, title = excluded.title, description = excluded.description,
      upload_date = excluded.upload_date, published_at = excluded.published_at, duration_sec = excluded.duration_sec,
      width = excluded.width, height = excluded.height, view_count = excluded.view_count, was_live = excluded.was_live,
      chapters_json = excluded.chapters_json, media_path = excluded.media_path, thumb_path = excluded.thumb_path,
      size = excluded.size, mtime_ms = excluded.mtime_ms, info_mtime_ms = excluded.info_mtime_ms, scanned_at = excluded.scanned_at`);
  const refresh = db.prepare("UPDATE youtube_videos SET thumb_path = ?, scanned_at = ? WHERE id = ?");
  const del = db.prepare("DELETE FROM youtube_videos WHERE id = ?");
  const getStmt = db.prepare("SELECT * FROM youtube_videos WHERE id = ?");

  const rel = (abs: string) => path.relative(absRoot, abs).split(path.sep).join("/");
  let running = false;

  async function scanOnce(): Promise<ScanSummary> {
    const t0 = Date.now();
    const sum: ScanSummary = { found: 0, added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, ms: 0 };
    const w = await walk(absRoot);
    if (!w) {
      // Root missing or unreadable (for example an unmounted volume): keep what we have.
      log(`youtube scan: cannot read YOUTUBE_ROOT, index left unchanged`);
      return sum;
    }
    const existing = new Map<string, { media_path: string; size: number; mtime_ms: number; info_mtime_ms: number }>();
    for (const r of selectAll.all() as unknown as (Row & { id: string })[]) existing.set(r.id, r);
    const byMedia = new Map<string, string>();
    for (const [id, r] of existing) byMedia.set(r.media_path, id);
    const seen = new Set<string>();
    const now = Date.now();
    db.exec("BEGIN");
    try {
      for (const { dir, files } of w.dirs) {
        for (const name of files) {
          if (!name.endsWith(INFO_SUFFIX)) continue;
          const base = name.slice(0, -INFO_SUFFIX.length);
          const mediaExt = MEDIA_EXTS.find((e) => files.has(base + e));
          if (!mediaExt) continue; // still downloading, or an orphan
          let infoSt, mediaSt;
          try {
            infoSt = await stat(path.join(dir, name));
            mediaSt = await stat(path.join(dir, base + mediaExt));
          } catch {
            sum.skipped++;
            continue;
          }
          const mediaRel = rel(path.join(dir, base + mediaExt));
          // yt-dlp writes "<base>.jpg"; Pinchflat names it "<base>-thumb.jpg"
          const thumbName = ["", "-thumb"].flatMap((s) => THUMB_EXTS.map((e) => base + s + e)).find((n) => files.has(n));
          const thumbRel = thumbName ? rel(path.join(dir, thumbName)) : null;

          // Unchanged files: find the row by media path (id unknown without parsing)
          const known = byMedia.get(mediaRel);
          const k = known ? existing.get(known)! : undefined;
          if (k && k.size === mediaSt.size && k.mtime_ms === Math.floor(mediaSt.mtimeMs) && k.info_mtime_ms === Math.floor(infoSt.mtimeMs)) {
            // Thumbnails can arrive later than the media: refresh that column cheaply
            refresh.run(thumbRel, now, known!);
            seen.add(known!);
            sum.found++;
            sum.unchanged++;
            continue;
          }
          let info;
          try {
            info = parseInfo(JSON.parse(await readFile(path.join(dir, name), "utf8")));
          } catch {
            info = null;
          }
          if (!info) {
            sum.skipped++;
            continue;
          }
          upsert.run(
            info.id, info.channel_id, info.channel, info.title, info.description, info.upload_date, info.published_at,
            info.duration_sec, info.width, info.height, info.view_count, info.was_live, info.chapters_json,
            mediaRel, thumbRel, mediaSt.size, Math.floor(mediaSt.mtimeMs), Math.floor(infoSt.mtimeMs), now,
          );
          seen.add(info.id);
          sum.found++;
          if (existing.has(info.id)) sum.updated++;
          else sum.added++;
        }
      }
      if (w.complete) {
        for (const id of existing.keys()) {
          if (!seen.has(id)) {
            del.run(id);
            sum.removed++;
          }
        }
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    sum.ms = Date.now() - t0;
    return sum;
  }

  const logSummary = (s: ScanSummary) =>
    log(`youtube scan: ${s.found} videos (added ${s.added}, updated ${s.updated}, unchanged ${s.unchanged}, removed ${s.removed}, skipped ${s.skipped}) in ${s.ms} ms`);

  let timer: NodeJS.Timeout | undefined;
  const index = {
    root: absRoot,
    get running() {
      return running;
    },
    /** Runs one scan; resolves null when one is already running. Never rejects. */
    async scan(): Promise<ScanSummary | null> {
      if (running) return null;
      running = true;
      try {
        const s = await scanOnce();
        logSummary(s);
        return s;
      } catch (e) {
        log(`youtube scan failed: ${(e as Error).message}`);
        return null;
      } finally {
        running = false;
      }
    },
    /** Starts a scan in the background. false when one is already running. */
    rescan(): boolean {
      if (running) return false;
      void index.scan();
      return true;
    },
    /** Scan now and then every `intervalSec` seconds. */
    start(intervalSec: number) {
      void index.scan();
      if (intervalSec > 0) {
        timer = setInterval(() => void index.scan(), intervalSec * 1000);
        timer.unref();
      }
    },
    close() {
      if (timer) clearInterval(timer);
    },

    get(id: string): YoutubeVideo | null {
      const r = getStmt.get(id) as Row | undefined;
      return r ? toVideo(r) : null;
    },
    channels(): YoutubeChannel[] {
      const rows = db
        .prepare(`SELECT channel_id AS id, MAX(channel) AS name, COUNT(*) AS videoCount, MAX(published_at) AS latestPublishedAt
          FROM youtube_videos GROUP BY channel_id ORDER BY latestPublishedAt DESC, id ASC`)
        .all() as unknown as { id: string; name: string; videoCount: number; latestPublishedAt: number }[];
      return rows.map((r) => ({ id: r.id, name: r.name || r.id, videoCount: Number(r.videoCount), latestPublishedAt: Number(r.latestPublishedAt) }));
    },
    list(opts: { channel?: string; q?: string; limit: number; offset: number }): { items: YoutubeVideo[]; total: number } {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (opts.channel) {
        where.push("channel_id = ?");
        args.push(opts.channel);
      }
      if (opts.q) {
        where.push("instr(lower(title), lower(?)) > 0");
        args.push(opts.q);
      }
      const w = where.length ? ` WHERE ${where.join(" AND ")}` : "";
      const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM youtube_videos${w}`).get(...args) as { n: number }).n);
      const rows = db
        .prepare(`SELECT * FROM youtube_videos${w} ORDER BY published_at DESC, id ASC LIMIT ? OFFSET ?`)
        .all(...args, opts.limit, opts.offset) as unknown as Row[];
      return { items: rows.map(toVideo), total };
    },

    /**
     * Deletes the media file, its info.json and its thumbnail (same directory, same base name) and the
     * directory if it is now empty. Every path is re-checked to be inside the root. Returns false if unknown.
     * Throws if a file could not be removed (the row is then kept): a YoutubeDeleteError when the
     * filesystem refused, checked before anything is changed so a refused delete leaves no trace.
     */
    async remove(id: string): Promise<boolean> {
      const r = getStmt.get(id) as Row | undefined;
      if (!r) return false;
      const dirRel = path.posix.dirname(r.media_path);
      const base = path.posix.basename(r.media_path, path.posix.extname(r.media_path));
      const targets = [r.media_path, `${dirRel === "." ? "" : dirRel + "/"}${base}${INFO_SUFFIX}`];
      if (r.thumb_path) targets.push(r.thumb_path);
      const files: string[] = [];
      for (const t of targets) {
        const f = await statMediaFile(absRoot, encodePath(t));
        if (f === "invalid") throw new Error("path outside root");
        if (f !== "missing") files.push(f.file);
      }
      await checkWritable(absRoot, [...new Set(files.map((f) => path.dirname(f)))]);
      const fsFail = (e: unknown, file: string): never => {
        if (e instanceof YoutubeDeleteError) throw e;
        const rel = path.relative(absRoot, file).split(path.sep).join("/");
        throw new YoutubeDeleteError(errnoOf(e), rel, describeFsError(errnoOf(e), rel));
      };
      // Remember the id, so a downloader hook can refuse to fetch it again (deploy/pinchflat/lifecycle)
      const list = path.join(absRoot, DELETED_LIST);
      await appendFile(list, `${id}\n`).catch((e) => fsFail(e, list));
      for (const file of files) await unlink(file).catch((e) => fsFail(e, file));
      if (dirRel !== ".") {
        const abs = path.resolve(absRoot, ...dirRel.split("/"));
        if (abs !== absRoot && abs.startsWith(absRoot + path.sep)) {
          try {
            await rmdir(abs); // fails if not empty: then it stays
          } catch {}
        }
      }
      del.run(id);
      return true;
    },
  };
  return index;
}

export type YoutubeIndex = ReturnType<typeof createYoutubeIndex>;
