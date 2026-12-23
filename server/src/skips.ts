// Finds the dead parts of a video (silence, "starting soon" / "be right back" screens) so the
// players can offer to skip them.
//
// Two steps: skipWorker.ts measures a video once (minutes, in the background) and the measurements
// are stored; findSkips() turns them into sections on every request (instant), so changing a
// threshold never needs a new analysis.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { statMediaFile } from "./media.js";
import type { YoutubeIndex } from "./youtube.js";

export const RATE = 16000;
/** Samples per speech-detector frame (32 ms). */
export const FRAME = 512;
/** Frames per stored value. */
export const BIN_FRAMES = 16;
/** Seconds per stored value. */
export const BIN = (FRAME * BIN_FRAMES) / RATE;
/** Bump when the measurements themselves change: every video is then analyzed again. */
export const FEATURES_VERSION = 1;

export interface Features {
  v: number;
  /** Per bin: level of its loudest frame, dBFS. */
  db: number[];
  /** Per bin: how many of its BIN_FRAMES frames contain speech. */
  speech: number[];
  /** Times of the keyframes, seconds. */
  keyframes: number[];
  /** Percent of the picture that changed between keyframe i and i + 1. */
  motion: number[];
}

export interface SkipConfig {
  /** Rule 1, silence: nothing louder than this (dBFS) ... */
  silenceDb: number;
  /** ... for at least this many seconds, whatever the picture does. */
  silenceSec: number;
  /** Rule 2, idle: nobody talks and at most this percent of the picture changes ... */
  stillPct: number;
  /** ... for at least this many seconds. Music may play. */
  idleSec: number;
}

export const SKIP_DEFAULTS: SkipConfig = { silenceDb: -50, silenceSec: 20, stillPct: 2, idleSec: 35 };

export function skipConfigFromEnv(env: NodeJS.ProcessEnv): SkipConfig {
  const num = (name: string, def: number) => {
    const raw = env[name]?.trim();
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : def;
  };
  return {
    silenceDb: num("SKIP_SILENCE_DB", SKIP_DEFAULTS.silenceDb),
    silenceSec: num("SKIP_SILENCE_SEC", SKIP_DEFAULTS.silenceSec),
    stillPct: num("SKIP_STILL_PCT", SKIP_DEFAULTS.stillPct),
    idleSec: num("SKIP_IDLE_SEC", SKIP_DEFAULTS.idleSec),
  };
}

export interface SkipSegment {
  /** Seconds. */
  start: number;
  end: number;
  kind: "silence" | "idle";
}

type Range = [start: number, end: number];

/** Runs of true bins as seconds; a run survives up to `gap` false bins in a row. */
function binRuns(n: number, test: (i: number) => boolean, gap: number): Range[] {
  const out: Range[] = [];
  let start = -1;
  let last = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && test(i)) {
      if (start < 0) start = i;
      last = i;
    } else if (start >= 0 && (i === n || i - last > gap)) {
      out.push([start * BIN, (last + 1) * BIN]);
      start = -1;
    }
  }
  return out;
}

/** Stretches in which every keyframe looks like the one before it. */
function stillRanges(f: Features, pct: number): Range[] {
  const out: Range[] = [];
  for (let i = 0; i < f.motion.length; i++) {
    if (f.motion[i] > pct) continue;
    const prev = out[out.length - 1];
    if (prev && prev[1] === f.keyframes[i]) prev[1] = f.keyframes[i + 1];
    else out.push([f.keyframes[i], f.keyframes[i + 1]]);
  }
  return out;
}

function intersect(a: Range[], b: Range[]): Range[] {
  const out: Range[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    const s = Math.max(a[i][0], b[j][0]);
    const e = Math.min(a[i][1], b[j][1]);
    if (e > s) out.push([s, e]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return out;
}

export function findSkips(f: Features, cfg: SkipConfig = SKIP_DEFAULTS): SkipSegment[] {
  const n = f.db.length;
  // One noisy half second (a click, a detector blip) doesn't end a section; two in a row do
  const silent = binRuns(n, (i) => f.db[i] <= cfg.silenceDb, 1).filter(([s, e]) => e - s >= cfg.silenceSec);
  const wordless = binRuns(n, (i) => f.speech[i] <= 2, 1);
  const idle = intersect(wordless, stillRanges(f, cfg.stillPct)).filter(([s, e]) => e - s >= cfg.idleSec);

  const all: SkipSegment[] = [
    ...silent.map(([start, end]) => ({ start, end, kind: "silence" as const })),
    ...idle.map(([start, end]) => ({ start, end, kind: "idle" as const })),
  ].sort((a, b) => a.start - b.start);
  const merged: SkipSegment[] = [];
  for (const s of all) {
    const prev = merged[merged.length - 1];
    if (prev && s.start <= prev.end + 2) {
      if (s.end - s.start > prev.end - prev.start) prev.kind = s.kind;
      prev.end = Math.max(prev.end, s.end);
    } else merged.push({ ...s });
  }
  // Stay a little inside, so the skip never cuts the first or last word
  const round = (t: number) => Math.round(t * 10) / 10;
  return merged.map((s) => ({ ...s, start: round(s.start > 1 ? s.start + 0.5 : 0), end: round(s.end - 1) }));
}

/** A video that can be analyzed. */
export interface SkipVideo {
  key: string;
  root: string;
  /** URL-encoded path under `root`, as in the media route. */
  path: string;
}

export type SkipStatus = "ready" | "pending" | "failed";

interface Row {
  size: number;
  mtime_ms: number;
  version: number;
  attempts: number;
  data: Uint8Array | null;
}

const MAX_ATTEMPTS = 3;
/** A file changed more recently than this may still be being written. */
const SETTLE_MS = 2 * 60_000;

export type Analyze = (file: string, signal: AbortSignal) => Promise<Buffer>;

/** Runs skipWorker in a child process. */
export function workerAnalyze(ffmpeg: string): Analyze {
  const worker = fileURLToPath(new URL("./skipWorker.js", import.meta.url));
  return (file, signal) =>
    new Promise((resolve, reject) => {
      const child: ChildProcess = spawn(process.execPath, [worker, file, ffmpeg], { stdio: ["ignore", "pipe", "pipe"], signal });
      const out: Buffer[] = [];
      let err = "";
      child.stdout!.on("data", (b: Buffer) => out.push(b));
      child.stderr!.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-500)));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.trim() || `worker exit ${code}`))));
    });
}

export class SkipService {
  private queue: SkipVideo[] = [];
  private known = new Map<string, SkipVideo>();
  private current: SkipVideo | null = null;
  private abort = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private refreshing: Promise<void> | null = null;

  constructor(
    private db: DatabaseSync,
    private opts: {
      config: SkipConfig;
      analyze: Analyze;
      /** Lists every video, newest first. */
      list: () => Promise<SkipVideo[]>;
      log?: (line: string) => void;
      settleMs?: number;
    },
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS skip_features(
      key TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      version INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      analyzed_at INTEGER NOT NULL,
      data BLOB
    )`);
  }

  /** Looks for new videos now and every `everySec` seconds. */
  start(everySec: number) {
    void this.refresh();
    if (everySec > 0) {
      this.timer = setInterval(() => void this.refresh(), everySec * 1000);
      this.timer.unref();
    }
  }

  close() {
    clearInterval(this.timer);
    this.queue = [];
    this.abort.abort();
  }

  /** Sections of one video, or null if there is no such video. A waiting video moves to the front. */
  async get(key: string): Promise<{ status: SkipStatus; segments: SkipSegment[] } | null> {
    let video = this.known.get(key);
    if (!video) {
      await this.refresh();
      video = this.known.get(key);
      if (!video) return null;
    }
    const state = await this.state(video);
    if (state.kind === "gone") return null;
    if (state.kind === "ready") {
      const features = JSON.parse(gunzipSync(state.data).toString()) as Features;
      return { status: "ready", segments: findSkips(features, this.opts.config) };
    }
    if (state.kind === "failed") return { status: "failed", segments: [] };
    if (state.kind === "todo" && this.current?.key !== key) {
      this.queue = [video, ...this.queue.filter((v) => v.key !== key)];
      void this.run();
    }
    return { status: "pending", segments: [] };
  }

  delete(key: string) {
    this.queue = this.queue.filter((v) => v.key !== key);
    this.known.delete(key);
    this.db.prepare("DELETE FROM skip_features WHERE key = ?").run(key);
  }

  refresh(): Promise<void> {
    return (this.refreshing ??= this.doRefresh().finally(() => (this.refreshing = null)));
  }

  private async doRefresh() {
    let videos: SkipVideo[];
    try {
      videos = await this.opts.list();
    } catch (e) {
      this.opts.log?.(`skips: could not list videos: ${(e as Error).message}`);
      return;
    }
    if (this.abort.signal.aborted) return;
    this.known = new Map(videos.map((v) => [v.key, v]));
    const queued = new Set(this.queue.map((v) => v.key));
    for (const v of videos) {
      if (queued.has(v.key) || this.current?.key === v.key) continue;
      if ((await this.state(v)).kind === "todo") this.queue.push(v);
    }
    void this.run();
  }

  private async state(
    v: SkipVideo,
  ): Promise<{ kind: "gone" | "settling" | "failed" } | { kind: "todo"; file: string; size: number; mtimeMs: number; attempts: number } | { kind: "ready"; data: Uint8Array }> {
    const media = await statMediaFile(v.root, v.path);
    if (media === "invalid" || media === "missing") return { kind: "gone" };
    const mtimeMs = Math.floor(media.mtimeMs);
    const row = this.db.prepare("SELECT * FROM skip_features WHERE key = ?").get(v.key) as Row | undefined;
    const same = row && row.size === media.size && row.mtime_ms === mtimeMs && row.version === FEATURES_VERSION;
    if (same && row.data) return { kind: "ready", data: row.data };
    if (same && row.attempts >= MAX_ATTEMPTS) return { kind: "failed" };
    if (Date.now() - mtimeMs < (this.opts.settleMs ?? SETTLE_MS)) return { kind: "settling" };
    return { kind: "todo", file: media.file, size: media.size, mtimeMs, attempts: same ? row.attempts : 0 };
  }

  /** Works through the queue, one video at a time (the videos share one slow disk). */
  private async run() {
    if (this.current) return;
    while (this.queue.length && !this.abort.signal.aborted) {
      const v = (this.current = this.queue.shift()!);
      try {
        const s = await this.state(v);
        if (s.kind !== "todo") continue;
        const started = Date.now();
        let data: Buffer | null = null;
        try {
          data = await this.opts.analyze(s.file, this.abort.signal);
          const found = findSkips(JSON.parse(gunzipSync(data).toString()) as Features, this.opts.config);
          this.opts.log?.(`skips ${v.key}: ${found.length} section(s), ${Math.round((Date.now() - started) / 1000)}s, ${this.queue.length} waiting`);
        } catch (e) {
          if (this.abort.signal.aborted) return;
          data = null;
          this.opts.log?.(`skips ${v.key}: analysis failed: ${(e as Error).message}`);
        }
        if (this.abort.signal.aborted || !this.known.has(v.key)) continue; // shutting down, or deleted meanwhile
        this.db
          .prepare(
            `INSERT OR REPLACE INTO skip_features(key, size, mtime_ms, version, attempts, analyzed_at, data)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(v.key, s.size, s.mtimeMs, FEATURES_VERSION, s.attempts + 1, Date.now(), data);
      } catch (e) {
        this.opts.log?.(`skips ${v.key}: ${(e as Error).message}`);
      } finally {
        this.current = null;
      }
    }
  }
}

/** Every finished Ganymede VOD stored as a file (its list needs no key), newest first. */
export async function listGanymedeVideos(url: string, root: string): Promise<SkipVideo[]> {
  const out: SkipVideo[] = [];
  const PAGE = 100;
  for (let offset = 0; offset < 10_000; offset += PAGE) {
    const res = await fetch(`${url.replace(/\/+$/, "")}/api/v1/vod/paginate?limit=${PAGE}&offset=${offset}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Ganymede answered ${res.status}`);
    const body = (await res.json()) as { data?: { data?: { id?: string; video_path?: string }[] } };
    const page = body.data?.data ?? [];
    for (const v of page) {
      const m = /^\/data\/videos\/(.+\.(?:mp4|mkv|m4a))$/i.exec(v.video_path ?? "");
      if (v.id && m) out.push({ key: `ganymede:${v.id}`, root, path: m[1].split("/").map(encodeURIComponent).join("/") });
    }
    if (page.length < PAGE) break;
  }
  return out;
}

export function listYoutubeVideos(index: YoutubeIndex): SkipVideo[] {
  const out: SkipVideo[] = [];
  for (let offset = 0; ; offset += 200) {
    const page = index.list({ limit: 200, offset });
    for (const v of page.items) out.push({ key: `youtube:${v.id}`, root: index.root, path: v.mediaPath });
    if (page.items.length < 200) return out;
  }
}
