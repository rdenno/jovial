import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync, existsSync, utimesSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { openStore } from "../src/db.js";
import { createYoutubeIndex, parseInfo } from "../src/youtube.js";
import { Transcoder } from "../src/transcode.js";

const TOKEN = "test-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
const FIXTURE = path.join(import.meta.dirname, "fixtures", "frag.mp4");

const tmp = mkdtempSync(path.join(tmpdir(), "jovial-yt-"));
let n = 0;
const transcoders: Transcoder[] = [];
after(() => {
  for (const t of transcoders) t.close();
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
});

interface Spec { id: string; title: string; channelId?: string; channel?: string; date?: string; ts?: number; thumb?: boolean | "pinchflat"; ext?: string; chapters?: boolean; dir?: string }

/** Writes `<dir>/<base>.info.json`, a media file and optionally a thumbnail. */
function addVideo(root: string, s: Spec) {
  const dir = path.join(root, ...(s.dir ?? `${s.channel ?? "Chan A"}/${s.date ?? "2026-01-01"} ${s.title}`).split("/"));
  mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `${s.title} [${s.id}]`);
  const info: Record<string, unknown> = {
    id: s.id,
    title: s.title,
    description: `about ${s.title}`,
    channel: s.channel ?? "Chan A",
    channel_id: s.channelId ?? "UCaaaaaaaa",
    upload_date: (s.date ?? "2026-01-01").replaceAll("-", ""),
    duration: 12.5,
    width: 1280,
    height: 720,
    view_count: 42,
    was_live: false,
    formats: [{ junk: true }],
  };
  if (s.ts !== undefined) info.timestamp = s.ts;
  info.chapters = s.chapters ? [{ start_time: 0, end_time: 5, title: "Intro" }, { start_time: 5, end_time: 12.5, title: "Rest" }] : null;
  writeFileSync(`${base}.info.json`, JSON.stringify(info));
  copyFileSync(FIXTURE, `${base}${s.ext ?? ".mp4"}`);
  if (s.thumb === "pinchflat") writeFileSync(`${base}-thumb.jpg`, "jpgdata");
  else if (s.thumb !== false) writeFileSync(`${base}.jpg`, "jpgdata");
  return { dir, base };
}

function setup(opts: { del?: boolean; transcode?: boolean; off?: boolean } = {}) {
  const root = path.join(tmp, `r${n++}`);
  mkdirSync(root, { recursive: true });
  const store = openStore(":memory:");
  const index = createYoutubeIndex(store.db, root, () => {});
  let transcoder: Transcoder | undefined;
  if (opts.transcode) {
    transcoder = new Transcoder({ dir: path.join(tmp, `w${n}`), log: () => {} });
    transcoders.push(transcoder);
  }
  const app = createApp(store, TOKEN, () => {}, {
    transcoder,
    youtube: opts.off ? undefined : { index, allowDelete: !!opts.del },
  });
  const req = (p: string, init: RequestInit = {}) => app.request(p, { headers: auth, ...init });
  return { root, store, index, app, req };
}

test("parseInfo keeps only what we need and rejects bad ids", () => {
  assert.equal(parseInfo({ id: "../x", title: "t" }), null);
  assert.equal(parseInfo([]), null);
  const p = parseInfo({ id: "abcDEF12345", title: "T", uploader: "Up", uploader_id: "@up", upload_date: "20250102", live_status: "was_live" })!;
  assert.equal(p.channel, "Up");
  assert.equal(p.channel_id, "@up");
  assert.equal(p.upload_date, "2025-01-02");
  assert.equal(p.published_at, Date.UTC(2025, 0, 2));
  assert.equal(p.was_live, 1);
  assert.equal(parseInfo({ id: "abcDEF12345", timestamp: 1700000000.4 })!.published_at, 1700000000400);
});

test("scan: indexes videos, ignores unfinished downloads, any folder depth", async () => {
  const { root, index, req } = setup();
  addVideo(root, { id: "vid00000001", title: "First", date: "2026-01-01", ts: 1767225600, chapters: true });
  addVideo(root, { id: "vid00000002", title: "Second", date: "2026-02-01", thumb: false, ext: ".webm" });
  addVideo(root, { id: "vid00000003", title: "Deep", dir: "x/y/z/deep", channel: "Chan B", channelId: "UCbbbbbbbb", date: "2026-03-01" });
  // info.json without media, and a media .part file only
  const d = path.join(root, "Chan A", "unfinished");
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, "U [vid00000004].info.json"), JSON.stringify({ id: "vid00000004", title: "U" }));
  writeFileSync(path.join(d, "U [vid00000004].mp4.part"), "x");
  writeFileSync(path.join(d, "U [vid00000004].f137.mp4"), "x");
  // broken json
  writeFileSync(path.join(d, "Bad [vid00000005].info.json"), "{nope");
  writeFileSync(path.join(d, "Bad [vid00000005].mp4"), "x");

  const s = await index.scan();
  assert.equal(s!.found, 3);
  assert.equal(s!.skipped, 1);
  const r = await req("/v1/sources/youtube/videos");
  const body = await r.json();
  assert.equal(body.total, 3);
  assert.deepEqual(body.items.map((v: any) => v.id), ["vid00000003", "vid00000002", "vid00000001"]);
  const first = body.items[2];
  assert.equal(first.title, "First");
  assert.equal(first.publishedAt, 1767225600000);
  assert.equal(first.uploadDate, "2026-01-01");
  assert.equal(first.durationSec, 12.5);
  assert.equal(first.viewCount, 42);
  assert.equal(first.wasLive, false);
  assert.deepEqual(first.chapters, [{ start: 0, end: 5, title: "Intro" }, { start: 5, end: 12.5, title: "Rest" }]);
  assert.equal(first.mediaPath, "Chan%20A/2026-01-01%20First/First%20%5Bvid00000001%5D.mp4");
  assert.equal(first.thumbPath, "Chan%20A/2026-01-01%20First/First%20%5Bvid00000001%5D.jpg");
  assert.equal(body.items[1].thumbPath, null);
  assert.deepEqual(body.items[1].chapters, []);
  assert.equal(body.items[0].mediaPath, "x/y/z/deep/Deep%20%5Bvid00000003%5D.mp4");
});

test("scan: Pinchflat's <name>-thumb.jpg thumbnails are found", async () => {
  const { root, index, req } = setup();
  addVideo(root, { id: "pfthumb0001", title: "Pf", thumb: "pinchflat" });
  await index.scan();
  const v = await (await req("/v1/sources/youtube/videos/pfthumb0001")).json();
  assert.equal(v.thumbPath, "Chan%20A/2026-01-01%20Pf/Pf%20%5Bpfthumb0001%5D-thumb.jpg");
});

test("listing: channel filter, search, paging, limit clamp, validation", async () => {
  const { root, index, req } = setup();
  for (let i = 1; i <= 5; i++) addVideo(root, { id: `aaa0000000${i}`, title: `Alpha ${i}`, date: `2026-01-0${i}` });
  addVideo(root, { id: "bbb00000001", title: "Beta Video", channel: "Chan B", channelId: "UCb", date: "2026-02-01" });
  await index.scan();
  const list = async (q: string) => (await req(`/v1/sources/youtube/videos${q}`)).json();
  assert.equal((await list("?channel=UCb")).total, 1);
  assert.equal((await list("?channel=nope")).total, 0);
  const s = await list("?q=ALPHA");
  assert.equal(s.total, 5);
  assert.equal((await list("?q=beta")).items[0].id, "bbb00000001");
  const p1 = await list("?channel=UCaaaaaaaa&limit=2&offset=0");
  const p2 = await list("?channel=UCaaaaaaaa&limit=2&offset=2");
  assert.equal(p1.total, 5);
  assert.deepEqual(p1.items.map((v: any) => v.title), ["Alpha 5", "Alpha 4"]);
  assert.deepEqual(p2.items.map((v: any) => v.title), ["Alpha 3", "Alpha 2"]);
  assert.equal((await list("?limit=9999")).items.length, 6);
  assert.equal((await list("?limit=0")).items.length, 1);
  assert.equal((await req("/v1/sources/youtube/videos?limit=abc")).status, 400);
  assert.equal((await req("/v1/sources/youtube/videos?offset=-1")).status, 400);
});

test("channels: aggregation sorted by latest upload", async () => {
  const { root, index, req } = setup();
  addVideo(root, { id: "aaa00000001", title: "A1", date: "2026-01-01" });
  addVideo(root, { id: "aaa00000002", title: "A2", date: "2026-01-05" });
  addVideo(root, { id: "bbb00000001", title: "B1", channel: "Chan B", channelId: "UCb", date: "2026-03-01" });
  await index.scan();
  const body = await (await req("/v1/sources/youtube/channels")).json();
  assert.deepEqual(body.items, [
    { id: "UCb", name: "Chan B", videoCount: 1, latestPublishedAt: Date.UTC(2026, 2, 1) },
    { id: "UCaaaaaaaa", name: "Chan A", videoCount: 2, latestPublishedAt: Date.UTC(2026, 0, 5) },
  ]);
});

test("get one video: found, unknown, bad id; auth required", async () => {
  const { root, index, req, app } = setup();
  addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  const r = await req("/v1/sources/youtube/videos/vid00000001");
  assert.equal(r.status, 200);
  assert.equal((await r.json()).title, "One");
  assert.equal((await req("/v1/sources/youtube/videos/vid00000009")).status, 404);
  assert.equal((await req("/v1/sources/youtube/videos/..")).status, 404);
  assert.equal((await app.request("/v1/sources/youtube/videos")).status, 401);
  assert.equal((await app.request("/v1/sources/youtube/channels")).status, 401);
});

test("rescan: picks up new files, updates changed info, drops deleted files, keeps the unchanged", async () => {
  const { root, index, req } = setup();
  const a = addVideo(root, { id: "vid00000001", title: "One" });
  addVideo(root, { id: "vid00000002", title: "Two" });
  assert.equal((await index.scan())!.added, 2);
  let s = (await index.scan())!;
  assert.equal(s.unchanged, 2);
  assert.equal(s.added + s.updated + s.removed, 0);

  // new video, changed title, removed video
  addVideo(root, { id: "vid00000003", title: "Three" });
  const info = `${a.base}.info.json`;
  writeFileSync(info, JSON.stringify({ id: "vid00000001", title: "One renamed", channel: "Chan A", channel_id: "UCaaaaaaaa", upload_date: "20260101" }));
  utimesSync(info, new Date(), new Date(Date.now() + 5000));
  rmSync(path.join(root, "Chan A", "2026-01-01 Two"), { recursive: true });
  s = (await index.scan())!;
  assert.deepEqual([s.added, s.updated, s.removed], [1, 1, 1]);
  const items = (await (await req("/v1/sources/youtube/videos")).json()).items.map((v: any) => v.title).sort();
  assert.deepEqual(items, ["One renamed", "Three"]);

  // the thumbnail may arrive after the media
  writeFileSync(`${a.base}.png`, "x");
  rmSync(`${a.base}.jpg`);
  await index.scan();
  assert.match((await (await req("/v1/sources/youtube/videos/vid00000001")).json()).thumbPath, /\.png$/);
});

test("scan: a missing root leaves the index alone; scans never overlap; POST rescan", async () => {
  const { root, index, req } = setup();
  addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  rmSync(root, { recursive: true });
  assert.equal((await index.scan())!.found, 0);
  assert.equal((await (await req("/v1/sources/youtube/videos")).json()).total, 1);

  mkdirSync(root, { recursive: true });
  const p1 = index.scan();
  const p2 = index.scan();
  assert.equal(await p2, null);
  await p1;
  const r = await req("/v1/sources/youtube/rescan", { method: "POST" });
  assert.equal(r.status, 202);
  assert.equal((await r.json()).started, true);
  const r2 = await req("/v1/sources/youtube/rescan", { method: "POST" });
  assert.equal(r2.status, 202);
  assert.equal(typeof (await r2.json()).started, "boolean");
  while (index.running) await new Promise((res) => setTimeout(res, 10));
  assert.equal((await (await req("/v1/sources/youtube/videos")).json()).total, 0);
});

test("capabilities and routes when YouTube is off", async () => {
  const off = setup({ off: true });
  const caps = await (await off.req("/v1/capabilities")).json();
  assert.equal(caps.youtube, false);
  assert.equal(caps.youtubeDelete, false);
  assert.equal((await off.req("/v1/sources/youtube/videos")).status, 404);
  assert.equal((await off.req("/v1/media/youtube/a.mp4")).status, 404);
  assert.equal((await off.req("/v1/vods/youtube/vid00000001", { method: "DELETE" })).status, 501);
  const on = await (await setup().req("/v1/capabilities")).json();
  assert.equal(on.youtube, true);
  assert.equal(on.youtubeDelete, false);
  assert.equal((await (await setup({ del: true }).req("/v1/capabilities")).json()).youtubeDelete, true);
});

test("delete: off by default", async () => {
  const { root, index, req } = setup();
  const v = addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  assert.equal((await req("/v1/vods/youtube/vid00000001", { method: "DELETE" })).status, 501);
  assert.equal(existsSync(`${v.base}.mp4`), true);
});

test("delete: removes only that video's files, the empty folder and the progress row", async () => {
  const { root, index, req, store } = setup({ del: true });
  const v = addVideo(root, { id: "vid00000001", title: "One" });
  const w = addVideo(root, { id: "vid00000002", title: "Two", dir: "Chan A/shared" });
  const w2 = addVideo(root, { id: "vid00000003", title: "Three", dir: "Chan A/shared" });
  writeFileSync(path.join(w.dir, "notes.txt"), "keep me");
  await index.scan();
  store.put({ key: "youtube:vid00000001", position_ms: 1, duration_ms: 2, watched: false, updated_at: 1, device: null });
  store.put({ key: "youtube:vid00000002", position_ms: 1, duration_ms: 2, watched: false, updated_at: 1, device: null });

  assert.equal((await req("/v1/vods/youtube/vid00000001", { method: "DELETE" })).status, 204);
  assert.equal(existsSync(v.dir), false);
  assert.equal(store.get("youtube:vid00000001"), null);
  assert.equal((await req("/v1/sources/youtube/videos/vid00000001")).status, 404);
  assert.equal((await req("/v1/vods/youtube/vid00000001", { method: "DELETE" })).status, 404);

  // shared folder: only the own files go, the folder stays
  assert.equal((await req("/v1/vods/youtube/vid00000002", { method: "DELETE" })).status, 204);
  assert.equal(existsSync(`${w.base}.mp4`), false);
  assert.equal(existsSync(`${w.base}.info.json`), false);
  assert.equal(existsSync(`${w.base}.jpg`), false);
  assert.equal(existsSync(`${w2.base}.mp4`), true);
  assert.equal(existsSync(path.join(w.dir, "notes.txt")), true);
  assert.equal(store.get("youtube:vid00000002"), null);
  // deleted ids are listed for the downloader hook
  assert.equal(readFileSync(path.join(root, ".jovial-deleted.txt"), "utf8"), "vid00000001\nvid00000002\n");
});

test("delete: a folder jovial-server may not write gives a clear 500 and changes nothing", { skip: process.getuid?.() === 0 && "root ignores file permissions" }, async () => {
  const { root, index, req } = setup({ del: true });
  const v = addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  chmodSync(v.dir, 0o555); // like a downloader running as another user: files readable, folder not writable
  try {
    const r = await req("/v1/vods/youtube/vid00000001", { method: "DELETE" });
    assert.equal(r.status, 500);
    const body = await r.json();
    assert.equal(body.error, "delete_failed");
    assert.equal(body.code, "EACCES");
    assert.match(body.message, /not allowed to change/);
    assert.equal(existsSync(`${v.base}.mp4`), true);
    assert.equal(existsSync(path.join(root, ".jovial-deleted.txt")), false); // nothing recorded
    assert.equal((await req("/v1/sources/youtube/videos/vid00000001")).status, 200);
  } finally {
    chmodSync(v.dir, 0o755);
  }
});

test("delete: bad ids and a tampered index cannot reach outside the root", async () => {
  const { root, index, req, store } = setup({ del: true });
  const outside = path.join(tmp, "outside.mp4");
  writeFileSync(outside, "precious");
  addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  assert.equal((await req("/v1/vods/youtube/..%2F..%2Fx", { method: "DELETE" })).status, 400);
  assert.equal((await req("/v1/vods/youtube/a", { method: "DELETE" })).status, 400);
  // a row pointing outside the root (corrupt database): refuse, keep the file and the row
  store.db.prepare("UPDATE youtube_videos SET media_path = ? WHERE id = ?").run("../outside.mp4", "vid00000001");
  const r = await req("/v1/vods/youtube/vid00000001", { method: "DELETE" });
  assert.equal(r.status, 500);
  assert.equal(existsSync(outside), true);
  assert.equal((await req("/v1/sources/youtube/videos/vid00000001")).status, 200);
});

test("media: videos and thumbnails stream from the youtube root with Range and ETag", async () => {
  const { root, index, req } = setup();
  addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  const v = await (await req("/v1/sources/youtube/videos/vid00000001")).json();
  const m = await req(`/v1/media/youtube/${v.mediaPath}`);
  assert.equal(m.status, 200);
  assert.equal(m.headers.get("content-type"), "video/mp4");
  assert.ok(m.headers.get("etag"));
  assert.equal(m.headers.get("accept-ranges"), "bytes");
  const full = Buffer.from(await m.arrayBuffer());
  const part = await req(`/v1/media/youtube/${v.mediaPath}`, { headers: { ...auth, Range: "bytes=100-199" } });
  assert.equal(part.status, 206);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), full.subarray(100, 200));
  const head = await req(`/v1/media/youtube/${v.mediaPath}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(full.length));
  const t = await req(`/v1/media/youtube/${v.thumbPath}`);
  assert.equal(t.headers.get("content-type"), "image/jpeg");
  assert.equal(await t.text(), "jpgdata");
  assert.equal((await req("/v1/media/youtube/nope.mp4")).status, 404);
  assert.equal((await req("/v1/media/youtube/..%2Fr0%2Fx.mp4")).status, 400);
  // the ganymede route does not serve the youtube root
  assert.equal((await req(`/v1/media/ganymede/${v.mediaPath}`)).status, 404);
});

test("hls: youtube source playlist, quality and path checks", async () => {
  const { root, index, req } = setup({ transcode: true });
  addVideo(root, { id: "vid00000001", title: "One" });
  await index.scan();
  const v = await (await req("/v1/sources/youtube/videos/vid00000001")).json();
  assert.equal((await req("/v1/capabilities").then((r) => r.json())).transcode, true);
  const pl = await req(`/v1/hls/youtube/${v.mediaPath}/360p/index.m3u8`);
  assert.equal(pl.status, 200);
  assert.match(await pl.text(), /#EXT-X-ENDLIST/);
  assert.equal((await req(`/v1/hls/youtube/${v.mediaPath}/1080p/index.m3u8`)).status, 404);
  assert.equal((await req("/v1/hls/youtube/nope.mp4/360p/index.m3u8")).status, 404);
  assert.equal((await req("/v1/hls/youtube/a%2F..%2F..%2Fx.mp4/360p/index.m3u8")).status, 400);
  assert.equal((await req(`/v1/hls/ganymede/${v.mediaPath}/360p/index.m3u8`)).status, 404);
  assert.equal((await req(`/v1/hls/youtube/${v.mediaPath}/360p/index.m3u8`, { headers: {} })).status, 401);
});
