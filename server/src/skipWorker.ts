// Child process: measures one video for skips.ts and writes the result (gzipped JSON) to stdout.
//   node skipWorker.js <video file> <ffmpeg path>
// A separate process, so the heavy work never blocks requests, runs at low priority, and can be killed.
// One ffmpeg pass gives mono 16 kHz audio and a tiny grey picture of every keyframe (decoding only
// keyframes is what makes this fast). Speech is detected with Silero VAD.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { constants, setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as ort from "onnxruntime-web";
import { patientRead } from "./patientRead.js";
import { BIN_FRAMES, FEATURES_VERSION, FRAME, RATE, type Features } from "./skips.js";

const W = 160;
const H = 90;
const CONTEXT = 64; // samples of the previous frame that Silero v5 wants in front of each frame
const PIXEL_CHANGED = 12; // grey levels; below this it is compression noise

/** Yields exactly `size` bytes at a time; an incomplete tail is dropped. */
async function* blocks(stream: Readable, size: number): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let have = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    parts.push(chunk);
    have += chunk.length;
    if (have < size) continue;
    const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
    let off = 0;
    for (; off + size <= all.length; off += size) yield all.subarray(off, off + size);
    parts = off < all.length ? [all.subarray(off)] : [];
    have = all.length - off;
  }
}

/** Whether an MP4 can be read front to back: its index (moov) comes before the media data. */
function streamable(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const b = Buffer.alloc(16);
    for (let off = 0, i = 0; i < 8 && readSync(fd, b, 0, 16, off) === 16; i++) {
      const type = b.toString("latin1", 4, 8);
      if (type === "moov") return true;
      const size = b.readUInt32BE(0) === 1 ? Number(b.readBigUInt64BE(8)) : b.readUInt32BE(0);
      if (type === "mdat" || size < 8) return false;
      off += size;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

async function main(file: string, ffmpeg: string) {
  setPriority(0, constants.priority.PRIORITY_LOW);
  ort.env.wasm.numThreads = 1;
  const vad = await ort.InferenceSession.create(
    readFileSync(fileURLToPath(new URL("../models/silero_vad_v5.onnx", import.meta.url))),
  );

  // ffmpeg reads in small pieces, which is slow on a spinning disk behind Docker's file sharing (and
  // it hops between the tracks, reading everything several times). Feeding it big sequential reads
  // is several times faster.
  const piped = streamable(file);
  const input = piped ? await open(file, "r") : null;
  const child = spawn(
    ffmpeg,
    [
      "-hide_banner", "-nostats", "-loglevel", "info",
      "-skip_frame", "nokey", "-i", piped ? "pipe:0" : file,
      "-map", "0:a:0", "-ac", "1", "-ar", String(RATE), "-af", "aresample=async=1:first_pts=0", "-f", "s16le", "pipe:1",
      "-map", "0:v:0?", "-vf", `scale=${W}:${H}:flags=area,format=gray,showinfo=checksum=0`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:3",
    ],
    { stdio: [piped ? "pipe" : "ignore", "pipe", "pipe", "pipe"] },
  );
  process.on("exit", () => child.kill("SIGKILL"));
  process.on("SIGTERM", () => process.exit(143));

  let readError: Error | undefined;
  if (input) {
    const chunks = patientRead(async (b, length, position) => (await input.read(b, 0, length, position)).bytesRead);
    pipeline(chunks, child.stdin as Writable).catch((e: NodeJS.ErrnoException) => {
      // EPIPE and the like only mean that ffmpeg stopped first; its exit code tells why
      if (e.syscall === "read") readError = e;
    });
  }

  const exit = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  // showinfo prints each keyframe's time on stderr, in the order the pictures arrive
  const times: number[] = [];
  let log = "";
  child.stderr!.setEncoding("utf8").on("data", (s: string) => {
    const lines = (log + s).split(/[\r\n]/);
    log = lines.pop()!.slice(-2000);
    for (const line of lines) {
      const m = /showinfo.* pts_time:\s*(-?[\d.]+)/.exec(line);
      if (m) times.push(Number(m[1]));
    }
  });

  const db: number[] = [];
  const speech: number[] = [];
  const audio = (async () => {
    const input = new Float32Array(CONTEXT + FRAME);
    const sr = new ort.Tensor("int64", BigInt64Array.of(BigInt(RATE)), []);
    let state = new ort.Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    let n = 0;
    let loudest = 0;
    let talking = 0;
    for await (const b of blocks(child.stdout as Readable, FRAME * 2)) {
      input.copyWithin(0, FRAME);
      let sum = 0;
      for (let i = 0; i < FRAME; i++) {
        const v = b.readInt16LE(i * 2) / 32768;
        input[CONTEXT + i] = v;
        sum += v * v;
      }
      const r = await vad.run({ input: new ort.Tensor("float32", input, [1, CONTEXT + FRAME]), state, sr });
      state = r.stateN as typeof state;
      if ((r.output.data as Float32Array)[0] > 0.5) talking++;
      loudest = Math.max(loudest, sum / FRAME);
      if (++n % BIN_FRAMES === 0) {
        db.push(Math.round(10 * Math.log10(loudest + 1e-10)));
        speech.push(talking);
        loudest = talking = 0;
      }
    }
  })();

  const motion: number[] = [];
  const video = (async () => {
    let prev: Buffer | null = null;
    for await (const b of blocks(child.stdio[3] as Readable, W * H)) {
      if (prev) {
        let changed = 0;
        for (let i = 0; i < b.length; i++) if (Math.abs(b[i] - prev[i]) > PIXEL_CHANGED) changed++;
        motion.push(Math.round((changed / b.length) * 1000) / 10);
      }
      prev = Buffer.from(b);
    }
  })();

  const [code] = await Promise.all([exit, audio, video]);
  if (readError) throw readError;
  if (code !== 0) throw new Error(`ffmpeg exit ${code}: ${log.trim().slice(-300)}`);
  if (!db.length) throw new Error("no audio decoded");
  const features: Features = {
    v: FEATURES_VERSION,
    db,
    speech,
    keyframes: times.slice(0, motion.length ? motion.length + 1 : 0).map((t) => Math.round(t * 100) / 100),
    motion,
  };
  await new Promise<void>((resolve) => process.stdout.write(gzipSync(JSON.stringify(features)), () => resolve()));
}

main(process.argv[2], process.argv[3] || "ffmpeg").then(
  () => process.exit(0),
  (e: Error) => {
    console.error(e.message);
    process.exit(1);
  },
);
