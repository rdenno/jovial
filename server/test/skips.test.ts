import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createApp } from "../src/app.js";
import { openStore } from "../src/db.js";
import { BIN, SkipService, findSkips, skipConfigFromEnv, type Features, type SkipVideo } from "../src/skips.js";

/** Builds measurements from [seconds, dB, speech frames per bin, motion %] parts; a keyframe every 2 s. */
function features(parts: [sec: number, db: number, speech: number, motion: number][]): Features {
  const f: Features = { v: 1, db: [], speech: [], keyframes: [], motion: [] };
  const total = parts.reduce((s, p) => s + p[0], 0);
  const at = (t: number) => {
    let end = 0;
    for (const p of parts) if (t < (end += p[0])) return p;
    return parts[parts.length - 1];
  };
  for (let t = 0; t < total; t += BIN) {
    f.db.push(at(t)[1]);
    f.speech.push(at(t)[2]);
  }
  for (let t = 0; t <= total; t += 2) f.keyframes.push(t);
  for (let i = 1; i < f.keyframes.length; i++) f.motion.push(at(f.keyframes[i] - 1)[3]);
  return f;
}
const talk: [number, number, number, number] = [60, -20, 10, 15];
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 2.5, `${a} is not near ${b}`);

test("silence of 20 s counts even when the picture moves; 15 s does not", () => {
  const [s, ...rest] = findSkips(features([talk, [25, -80, 0, 40], talk]));
  assert.equal(rest.length, 0);
  assert.equal(s.kind, "silence");
  near(s.start, 60);
  near(s.end, 85);
  assert.deepEqual(findSkips(features([talk, [15, -80, 0, 40], talk])), []);
});

test("music on a still picture counts from 35 s", () => {
  const [s] = findSkips(features([[300, -20, 0, 0.3], talk]));
  assert.equal(s.kind, "idle");
  assert.equal(s.start, 0);
  near(s.end, 300);
  assert.deepEqual(findSkips(features([talk, [30, -20, 0, 0.3], talk])), []);
});

test("music with motion, and talking over a still picture, never count", () => {
  assert.deepEqual(findSkips(features([talk, [300, -20, 0, 12], talk])), []);
  assert.deepEqual(findSkips(features([talk, [300, -20, 8, 0], talk])), []);
});

test("one blip doesn't split a section, a spoken sentence does", () => {
  const f = features([talk, [60, -80, 0, 0], talk]);
  const mid = Math.round(90 / BIN);
  f.db[mid] = -10;
  assert.equal(findSkips(f).length, 1);
  for (let i = 0; i < 6; i++) {
    f.db[mid + i] = -10;
    f.speech[mid + i] = 12;
  }
  assert.equal(findSkips(f).length, 2);
});

test("overlapping rules give one section, and audio-only files still get silence", () => {
  assert.equal(findSkips(features([talk, [40, -80, 0, 0], [60, -20, 0, 0], talk])).length, 1);
  const f = features([talk, [40, -80, 0, 0], talk]);
  f.keyframes = [];
  f.motion = [];
  assert.equal(findSkips(f)[0].kind, "silence");
});

test("thresholds come from the environment", () => {
  const cfg = skipConfigFromEnv({ SKIP_SILENCE_SEC: "10", SKIP_IDLE_SEC: "nope" });
  assert.equal(cfg.silenceSec, 10);
  assert.equal(cfg.idleSec, 35);
  assert.equal(findSkips(features([talk, [15, -80, 0, 40], talk]), cfg).length, 1);
});

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "timed out");
};

test("service: queues, stores, serves, re-analyzes changed files, gives up on broken ones", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "skips-"));
  const store = openStore(":memory:");
  try {
    for (const n of ["a", "b", "bad"]) writeFileSync(path.join(dir, `${n}.mp4`), n);
    const calls: string[] = [];
    let running = 0;
    const videos: SkipVideo[] = ["a", "b", "bad", "missing"].map((n) => ({ key: `ganymede:${n}`, root: dir, path: `${n}.mp4` }));
    const svc = new SkipService(store.db, {
      config: skipConfigFromEnv({}),
      list: async () => videos,
      settleMs: -1e9,
      analyze: async (file) => {
        assert.equal(++running, 1, "one at a time");
        calls.push(path.basename(file));
        await new Promise((r) => setTimeout(r, 20));
        running--;
        if (file.endsWith("bad.mp4")) throw new Error("no audio");
        return gzipSync(JSON.stringify(features([talk, [30, -80, 0, 0], talk])));
      },
    });
    const app = createApp(store, "t", () => {}, { skips: svc });
    const get = (k: string, auth = true) => app.request(`/v1/skips/${encodeURIComponent(k)}`, { headers: auth ? { Authorization: "Bearer t" } : {} });

    assert.equal((await get("ganymede:a", false)).status, 401);
    assert.equal((await get("ganymede:nope")).status, 404);
    assert.equal((await get("ganymede:missing")).status, 404);
    assert.equal(((await (await get("ganymede:b")).json()) as { status: string }).status, "pending");
    await waitFor(() => calls.length === 3 && running === 0);
    await new Promise((r) => setTimeout(r, 30));
    const a = (await (await get("ganymede:a")).json()) as { status: string; segments: { kind: string }[] };
    assert.equal(a.status, "ready");
    assert.equal(a.segments.length, 1);

    for (let i = 2; i <= 3; i++) {
      await svc.refresh();
      await waitFor(() => calls.filter((c) => c === "bad.mp4").length === i && running === 0);
      await new Promise((r) => setTimeout(r, 30));
    }
    await svc.refresh();
    assert.equal(((await (await get("ganymede:bad")).json()) as { status: string }).status, "failed");
    assert.equal(calls.filter((c) => c === "a.mp4").length, 1);

    writeFileSync(path.join(dir, "a.mp4"), "a longer file");
    await svc.refresh();
    await waitFor(() => calls.filter((c) => c === "a.mp4").length === 2 && running === 0);

    svc.delete("ganymede:b");
    assert.equal((store.db.prepare("SELECT count(*) n FROM skip_features WHERE key = 'ganymede:b'").get() as { n: number }).n, 0);
    const caps = (await (await app.request("/v1/capabilities", { headers: { Authorization: "Bearer t" } })).json()) as { skips: boolean };
    assert.equal(caps.skips, true);
    svc.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
test("worker measures a real file", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const { gunzipSync } = await import("node:zlib");
  const dir = mkdtempSync(path.join(tmpdir(), "skipw-"));
  try {
    const file = path.join(dir, "v.mp4");
    // 30 s of moving picture and tone, then 40 s of a still picture with a quieter tone, then 25 s of silence
    const gen = spawnSync("ffmpeg", ["-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=30", "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=10:d=65",
      "-f", "lavfi", "-i", "sine=f=440:d=70", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=25",
      "-filter_complex", "[0:v][1:v]concat=n=2[v];[2:a][3:a]concat=n=2:v=0:a=1[a]",
      "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", "-c:a", "aac", file]);
    assert.equal(gen.status, 0, gen.stderr.toString());
    const worker = path.resolve(import.meta.dirname, "../src/skipWorker.ts");
    const run = spawnSync(process.execPath, ["--import", "tsx", worker, file, "ffmpeg"], { maxBuffer: 1e8 });
    assert.equal(run.status, 0, run.stderr.toString());
    const f = JSON.parse(gunzipSync(run.stdout).toString()) as Features;
    near(f.db.length * BIN, 95);
    assert.equal(f.keyframes.length, f.motion.length + 1);
    const segs = findSkips(f);
    assert.equal(segs.length, 1);
    near(segs[0].start, 31);
    near(segs[0].end, 94);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
