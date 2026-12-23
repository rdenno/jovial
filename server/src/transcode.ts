// On-demand HLS transcoding of Ganymede videos into lower qualities (360p, audio only).
//
// Ganymede stores one file per VOD, at the quality it was archived in. For a lower quality the server
// publishes a VOD-style HLS playlist covering the whole video in fixed SEGMENT_SEC segments, and
// produces the segments with one ffmpeg process per (file, quality) that runs ahead of the player:
//
// - A segment request inside the range the current process is producing waits for that file.
// - A request outside it (a seek) kills the process and starts a new one at that segment. Every
//   process seeks with `-ss <segment start>` and offsets its timestamps by the same amount, so segment
//   N always starts at N * SEGMENT_SEC whichever process made it, and seeking in the player is exact.
// - A process that gets more than MAX_AHEAD segments ahead of the player is paused (SIGSTOP) and
//   resumed when the player catches up; old segments are deleted; idle processes are stopped.

import { spawn, spawnSync, execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { patchMp4Header } from "./mp4.js";
import { Lru, readHead, type MediaFile } from "./media.js";

export const SEGMENT_SEC = 6;
export const QUALITIES = ["360p", "audio"] as const;
export type Quality = (typeof QUALITIES)[number];
export const isQuality = (q: string): q is Quality => (QUALITIES as readonly string[]).includes(q);

/** A request this many segments past what the running process has produced restarts it there. */
const RESTART_GAP = 2;
/** Pause the process once it is this many segments ahead of the last one requested (2 minutes). */
const MAX_AHEAD = 20;
/** Segments further behind the last one requested than this are deleted. */
const KEEP_BEHIND = 10;
const POLL_MS = 100;
const TICK_MS = 1000;

export interface TranscoderOptions {
  ffmpeg?: string;
  ffprobe?: string;
  /** Scratch directory for segments (one subdirectory per running process). */
  dir?: string;
  /** Running ffmpeg processes at most; the least recently used is stopped to make room. */
  maxJobs?: number;
  /** Stop a process nobody has asked for a segment in this long. */
  idleMs?: number;
  /** How long a segment request waits for ffmpeg. */
  waitMs?: number;
  /** x264 preset for 360p. */
  preset?: string;
  log?: (line: string) => void;
}

interface Job {
  key: string;
  file: string;
  mtimeMs: number;
  quality: Quality;
  dir: string;
  proc: ChildProcess;
  /** First segment this process produces. */
  start: number;
  /** Highest segment known to be complete (start - 1 before the first). */
  highest: number;
  lastRequested: number;
  lastUse: number;
  /** Segments below this have been deleted. */
  cleanedTo: number;
  exited: boolean;
  killed: boolean;
  stopped: boolean;
  stderr: string;
}

interface MediaInfo {
  duration: number | null;
  /** Start of the file with its seek index corrected, when the file's own is wrong (see mp4.ts). */
  head: Buffer | null;
}

/**
 * ffmpeg input that reads `headFile` in place of the first `headSize` bytes of `file`. ffmpeg seeks by
 * the file's own index, so with a wrong one it would decode nothing after the first gap.
 */
export function inputWithHead(file: string, size: number, headFile: string, headSize: number): string {
  return `concat:${headFile}|subfile,,start,${headSize},end,${size},,:${file}`;
}

/** ffmpeg arguments for a process that writes segments start, start+1, ... of `file` into `dir`. */
export function ffmpegArgs(quality: Quality, file: string, start: number, dir: string, preset = "veryfast"): string[] {
  const t = String(start * SEGMENT_SEC);
  const codec =
    quality === "audio"
      ? ["-map", "0:a:0", "-vn"]
      : [
          "-map", "0:v:0", "-map", "0:a:0?",
          "-vf", "scale=w=-2:h='min(360,ih)',fps=30",
          "-c:v", "libx264", "-preset", preset, "-crf", "26", "-maxrate", "900k", "-bufsize", "1800k",
          "-profile:v", "main", "-pix_fmt", "yuv420p",
          // A keyframe at every segment boundary, so segments are exactly SEGMENT_SEC long
          "-force_key_frames", `expr:gte(t,n_forced*${SEGMENT_SEC})`,
        ];
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    "-ss", t, "-i", file,
    ...codec,
    // Audio is re-encoded too: stream copy would start at the keyframe before the seek point
    "-c:a", "aac", "-b:a", quality === "audio" ? "128k" : "96k", "-ac", "2",
    // Timestamps = position in the original video, with no muxer delay added
    "-output_ts_offset", t, "-muxdelay", "0", "-muxpreload", "0",
    "-f", "hls", "-hls_time", String(SEGMENT_SEC), "-hls_list_size", "0",
    // Segments are written as .tmp and renamed when complete, so an existing .ts is always whole
    "-hls_flags", "temp_file",
    "-start_number", String(start),
    "-hls_segment_filename", path.join(dir, "seg-%d.ts"),
    path.join(dir, "ffmpeg.m3u8"),
  ];
}

/** VOD playlist covering `durationSec` in SEGMENT_SEC segments named 0.ts, 1.ts, ... */
export function buildPlaylist(durationSec: number): string {
  const count = segmentCount(durationSec);
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${SEGMENT_SEC}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
  ];
  for (let i = 0; i < count; i++) {
    const len = Math.min(SEGMENT_SEC, durationSec - i * SEGMENT_SEC);
    lines.push(`#EXTINF:${len.toFixed(3)},`, `${i}.ts`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

export const segmentCount = (durationSec: number) => Math.max(1, Math.ceil(durationSec / SEGMENT_SEC - 1e-6));

/** True when `ffmpeg -version` runs. */
export function ffmpegAvailable(ffmpeg = "ffmpeg"): boolean {
  try {
    return spawnSync(ffmpeg, ["-version"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  } catch {
    return false;
  }
}

const segPath = (dir: string, n: number) => path.join(dir, `seg-${n}.ts`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Transcoder {
  private jobs = new Map<string, Job>();
  private infos = new Lru<MediaInfo>(64);
  private timer: NodeJS.Timeout;
  private seq = 0;
  private readonly o: Required<TranscoderOptions>;

  constructor(opts: TranscoderOptions = {}) {
    this.o = {
      ffmpeg: opts.ffmpeg ?? "ffmpeg",
      ffprobe: opts.ffprobe ?? "ffprobe",
      dir: opts.dir ?? path.join(tmpdir(), "jovial-hls"),
      maxJobs: Math.max(1, opts.maxJobs ?? 2),
      idleMs: opts.idleMs ?? 120_000,
      waitMs: opts.waitMs ?? 45_000,
      preset: opts.preset ?? "veryfast",
      log: opts.log ?? console.log,
    };
    // Leftovers of an earlier run are useless: start clean
    rmSync(this.o.dir, { recursive: true, force: true });
    mkdirSync(this.o.dir, { recursive: true });
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  /** Duration in seconds: from the MP4's sidx index (Ganymede files), else ffprobe. null if unknown. */
  async duration(media: MediaFile): Promise<number | null> {
    return (await this.info(media)).duration;
  }

  private async info(media: MediaFile): Promise<MediaInfo> {
    const key = `${media.file}|${media.size}|${media.mtimeMs}`;
    const hit = this.infos.get(key);
    if (hit) return hit;
    const info: MediaInfo = { duration: null, head: null };
    try {
      const patched = patchMp4Header(await readHead(media.file, media.size));
      info.duration = patched?.durationSec ?? null;
      // A copy: the patched bytes may be a view of a bigger buffer. "|" separates concat's files
      if (patched?.indexRepaired && !media.file.includes("|")) info.head = Buffer.from(patched.bytes);
    } catch {
      /* unreadable: ffprobe tells */
    }
    if (!info.duration) info.duration = await this.probe(media.file);
    if (info.duration !== null) this.infos.set(key, info);
    return info;
  }

  private probe(file: string): Promise<number | null> {
    return new Promise((resolve) => {
      execFile(
        this.o.ffprobe,
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
        { timeout: 20_000 },
        (err, stdout) => {
          const d = Number(String(stdout).trim());
          resolve(!err && Number.isFinite(d) && d > 0 ? d : null);
        },
      );
    });
  }

  async playlist(media: MediaFile): Promise<string | null> {
    const d = await this.duration(media);
    return d ? buildPlaylist(d) : null;
  }

  /**
   * Path of segment `n` once it is complete, starting or restarting ffmpeg as needed.
   * null: no such segment. Throws when ffmpeg fails or takes longer than waitMs.
   */
  async segment(media: MediaFile, quality: Quality, n: number): Promise<string | null> {
    const { duration: d, head } = await this.info(media);
    if (!d || n < 0 || n >= segmentCount(d)) return null;
    const key = `${media.file}|${quality}`;
    let job = this.jobs.get(key);
    if (job && job.mtimeMs !== media.mtimeMs) {
      this.stop(job);
      job = undefined;
    }
    if (job) {
      this.advance(job);
      const ready = existsSync(segPath(job.dir, n));
      if (!ready && (job.exited || n < job.start || n > job.highest + RESTART_GAP)) {
        this.stop(job);
        job = undefined;
      } else {
        this.touch(job, n);
        if (ready) return segPath(job.dir, n);
      }
    }
    if (!job) job = this.startJob(key, media, quality, n, head);
    return this.waitFor(job, n);
  }

  private touch(job: Job, n: number) {
    job.lastUse = Date.now();
    job.lastRequested = n;
    if (job.stopped && job.highest < n + MAX_AHEAD) this.resume(job);
  }

  private startJob(key: string, media: MediaFile, quality: Quality, start: number, head: Buffer | null): Job {
    while (this.jobs.size >= this.o.maxJobs) {
      const oldest = [...this.jobs.values()].sort((a, b) => a.lastUse - b.lastUse)[0];
      this.stop(oldest);
    }
    const dir = path.join(this.o.dir, `${Date.now().toString(36)}-${(this.seq++).toString(36)}`);
    mkdirSync(dir, { recursive: true });
    let input = media.file;
    if (head) {
      const headFile = path.join(dir, "head.mp4");
      writeFileSync(headFile, head);
      input = inputWithHead(media.file, media.size, headFile, head.length);
    }
    const proc = spawn(this.o.ffmpeg, ffmpegArgs(quality, input, start, dir, this.o.preset), {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const job: Job = {
      key, file: media.file, mtimeMs: media.mtimeMs, quality, dir, proc, start,
      highest: start - 1, lastRequested: start, lastUse: Date.now(), cleanedTo: start,
      exited: false, killed: false, stopped: false, stderr: "",
    };
    proc.stderr?.on("data", (b: Buffer) => {
      job.stderr = (job.stderr + b.toString()).slice(-2000);
    });
    const onEnd = (code: number | null, err?: Error) => {
      if (job.exited) return;
      job.exited = true;
      this.advance(job);
      if (!job.killed && code !== 0) {
        this.o.log(`transcode ${quality} failed (${err?.message ?? `exit ${code}`}): ${job.stderr.trim().split("\n").pop() ?? ""}`);
      }
      if (job.killed) rmSync(dir, { recursive: true, force: true });
    };
    proc.on("exit", (code) => onEnd(code));
    proc.on("error", (err) => onEnd(null, err));
    this.jobs.set(key, job);
    this.o.log(`transcode ${quality} start at segment ${start}: ${path.basename(media.file)}`);
    return job;
  }

  private async waitFor(job: Job, n: number): Promise<string | null> {
    const deadline = Date.now() + this.o.waitMs;
    const p = segPath(job.dir, n);
    for (;;) {
      if (existsSync(p)) {
        this.advance(job);
        return p;
      }
      if (job.killed) throw new Error("transcode was replaced");
      if (job.exited) {
        this.advance(job);
        if (existsSync(p)) return p;
        // Finished without it: the video ends earlier than its index said
        if (job.stderr.trim() === "" && job.highest >= job.start) return null;
        throw new Error(job.stderr.trim().split("\n").pop() || "ffmpeg failed");
      }
      if (Date.now() > deadline) throw new Error("transcode timed out");
      await sleep(POLL_MS);
    }
  }

  /** Moves job.highest past every complete segment. */
  private advance(job: Job) {
    while (existsSync(segPath(job.dir, job.highest + 1))) job.highest++;
  }

  private resume(job: Job) {
    try {
      job.proc.kill("SIGCONT");
    } catch {
      /* not supported here */
    }
    job.stopped = false;
  }

  private stop(job: Job) {
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
    job.killed = true;
    if (job.exited) {
      rmSync(job.dir, { recursive: true, force: true });
      return;
    }
    try {
      job.proc.kill("SIGKILL");
    } catch {
      rmSync(job.dir, { recursive: true, force: true });
    }
  }

  private tick() {
    const now = Date.now();
    for (const job of [...this.jobs.values()]) {
      if (now - job.lastUse > this.o.idleMs) {
        this.stop(job);
        continue;
      }
      this.advance(job);
      if (!job.exited) {
        if (!job.stopped && job.highest >= job.lastRequested + MAX_AHEAD) {
          try {
            job.proc.kill("SIGSTOP");
            job.stopped = true;
          } catch {
            /* not supported here (Windows): let it run */
          }
        } else if (job.stopped && job.highest < job.lastRequested + MAX_AHEAD) {
          this.resume(job);
        }
      }
      for (; job.cleanedTo < job.lastRequested - KEEP_BEHIND; job.cleanedTo++) {
        try {
          unlinkSync(segPath(job.dir, job.cleanedTo));
        } catch {
          /* already gone */
        }
      }
    }
  }

  /** Stops every process and removes the scratch directory. */
  close() {
    clearInterval(this.timer);
    for (const job of [...this.jobs.values()]) this.stop(job);
    setTimeout(() => rmSync(this.o.dir, { recursive: true, force: true }), 200).unref();
  }
}
