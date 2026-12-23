import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { openStore } from "../src/db.js";
import { patchMp4Header } from "../src/mp4.js";
import { withBrokenIndex } from "./fixtures/brokenIndex.js";
import { Transcoder, buildPlaylist, ffmpegAvailable, ffmpegArgs, segmentCount } from "../src/transcode.js";

const TOKEN = "test-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
const FIXTURE = path.join(import.meta.dirname, "fixtures", "frag.mp4");
const HAVE_FFMPEG = ffmpegAvailable();

const root = mkdtempSync(path.join(tmpdir(), "jovial-hls-"));
const mediaRoot = path.join(root, "media");
mkdirSync(path.join(mediaRoot, "chan", "vod1"), { recursive: true });
copyFileSync(FIXTURE, path.join(mediaRoot, "chan", "vod1", "v.mp4"));
writeFileSync(path.join(mediaRoot, "chan", "vod1", "broken index, [1].mp4"), withBrokenIndex(readFileSync(FIXTURE), 1));
writeFileSync(path.join(root, "secret.mp4"), "x");

const transcoders: Transcoder[] = [];
const mk = (withTranscoder = true) => {
  const transcoder = withTranscoder ? new Transcoder({ dir: path.join(root, "work" + transcoders.length), log: () => {} }) : undefined;
  if (transcoder) transcoders.push(transcoder);
  const app = createApp(openStore(":memory:"), TOKEN, () => {}, { mediaRoot, transcoder });
  return (p: string, headers: Record<string, string> = auth) => app.request(p, { headers });
};
after(() => {
  for (const t of transcoders) t.close();
  // On Windows a just-killed ffmpeg can still hold its files for a moment; a leftover temp dir is harmless
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
});

const probe = (file: string) =>
  execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,start_time,height", "-of", "json", file]).toString();

test("playlist covers the duration in 6 s segments", () => {
  const p = buildPlaylist(14.5);
  assert.equal(segmentCount(14.5), 3);
  assert.match(p, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(p, /#EXTINF:6\.000,\n0\.ts\n#EXTINF:6\.000,\n1\.ts\n#EXTINF:2\.500,\n2\.ts\n#EXT-X-ENDLIST/);
  assert.equal(segmentCount(12), 2);
});

test("ffmpeg args seek and offset timestamps to the segment start", () => {
  const a = ffmpegArgs("360p", "/m/v.mp4", 5, "/w");
  assert.equal(a[a.indexOf("-ss") + 1], "30");
  assert.equal(a[a.indexOf("-output_ts_offset") + 1], "30");
  assert.equal(a[a.indexOf("-start_number") + 1], "5");
  assert.ok(ffmpegArgs("audio", "/m/v.mp4", 0, "/w").includes("-vn"));
});

test("hls: needs the token, a transcoder and a valid path", async () => {
  const req = mk();
  assert.equal((await req("/v1/hls/ganymede/chan/vod1/v.mp4/360p/index.m3u8", {})).status, 401);
  assert.equal((await req("/v1/hls/ganymede/chan/vod1/v.mp4/1080p/index.m3u8")).status, 404);
  assert.equal((await req("/v1/hls/ganymede/chan/vod1/nope.mp4/360p/index.m3u8")).status, 404);
  assert.equal((await req("/v1/hls/ganymede/chan/..%2F..%2Fsecret.mp4/360p/index.m3u8")).status, 400);
  assert.equal((await mk(false)("/v1/hls/ganymede/chan/vod1/v.mp4/360p/index.m3u8")).status, 404);
  const caps = await (await mk(false)("/v1/capabilities")).json();
  assert.equal(caps.transcode, false);
});

test("hls: playlist and capabilities", async () => {
  const req = mk();
  const r = await req("/v1/hls/ganymede/chan/vod1/v.mp4/audio/index.m3u8");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/vnd.apple.mpegurl");
  const text = await r.text();
  assert.match(text, /^#EXTM3U/);
  assert.match(text, /\n0\.ts\n/);
  assert.match(text, /\n1\.ts\n/); // fixture is ~12 s
  assert.equal((await req("/v1/hls/ganymede/chan/vod1/v.mp4/audio/99.ts")).status, 404);
  const caps = await (await req("/v1/capabilities")).json();
  assert.deepEqual(caps.qualities, ["360p", "audio"]);
  assert.equal(caps.transcode, true);
});

for (const quality of ["360p", "audio"] as const) {
  test(`hls: ${quality} segments start at their playlist time`, { skip: !HAVE_FFMPEG && "ffmpeg not installed" }, async () => {
    const req = mk();
    const out = path.join(root, `out-${quality}`);
    mkdirSync(out, { recursive: true });
    // Ask for segment 1 first (a "seek"), then 0 (before the running process: restarts it)
    for (const n of [1, 0]) {
      const r = await req(`/v1/hls/ganymede/chan/vod1/v.mp4/${quality}/${n}.ts`);
      assert.equal(r.status, 200, await r.clone().text());
      assert.equal(r.headers.get("content-type"), "video/mp2t");
      const file = path.join(out, `${n}.ts`);
      writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      const streams = JSON.parse(probe(file)).streams as { codec_type: string; start_time: string; height?: number }[];
      const video = streams.find((s) => s.codec_type === "video");
      const audio = streams.find((s) => s.codec_type === "audio");
      if (quality === "audio") assert.equal(video, undefined);
      else {
        assert.ok(video, "has video");
        assert.ok((video.height ?? 0) <= 360, `height ${video.height}`);
        assert.ok(Math.abs(Number(video.start_time) - n * 6) < 0.1, `video starts at ${video.start_time}`);
      }
      if (audio) assert.ok(Math.abs(Number(audio.start_time) - n * 6) < 0.1, `audio starts at ${audio.start_time}`);
    }
  });
}

// ffmpeg reads all of the small fixture up front and never needs its index, so the broken output of a long
// video can't be shown here: check that ffmpeg gets the repaired header, and that this input works
test("hls: a file with a wrong seek index is read through its repaired header", { skip: !HAVE_FFMPEG && "ffmpeg not installed" }, async () => {
  const work = path.join(root, "work" + transcoders.length);
  const req = mk();
  const r = await req(`/v1/hls/ganymede/chan/vod1/${encodeURIComponent("broken index, [1].mp4")}/360p/1.ts`);
  assert.equal(r.status, 200, await r.clone().text());
  const [job] = readdirSync(work);
  assert.ok(readFileSync(path.join(work, job, "head.mp4")).equals(patchMp4Header(withBrokenIndex(readFileSync(FIXTURE), 1))!.bytes));
  const file = path.join(root, "broken-1.ts");
  writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  const frames = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-count_packets", "-show_entries", "stream=nb_read_packets,start_time", "-of", "json", file]);
  const video = JSON.parse(frames.toString()).streams[0];
  assert.ok(Math.abs(Number(video.start_time) - 6) < 0.1, `starts at ${video.start_time}`);
  assert.ok(Number(video.nb_read_packets) >= 175, `${video.nb_read_packets} frames of 180`);
});
