import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { openStore } from "../src/db.js";
import { patchMp4Header } from "../src/mp4.js";
import { readIndex, withBrokenIndex } from "./fixtures/brokenIndex.js";

const TOKEN = "test-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
const FIXTURE = path.join(import.meta.dirname, "fixtures", "frag.mp4");
const original = readFileSync(FIXTURE);
const P = "/v1/media/ganymede/";

const root = mkdtempSync(path.join(tmpdir(), "jovial-media-"));
mkdirSync(path.join(root, "chan", "vod1"), { recursive: true });
copyFileSync(FIXTURE, path.join(root, "chan", "vod1", "vod1-video.mp4"));
writeFileSync(path.join(root, "chan", "vod1", "info.json"), '{"a":1}');
writeFileSync(path.join(root, "chan", "vod1", "thumb.jpg"), "jpg");
writeFileSync(path.join(root, "outside-secret.txt"), "secret");
mkdirSync(path.join(root, "sub"));
const mediaRoot = path.join(root, "sub");
mkdirSync(path.join(mediaRoot, "chan"), { recursive: true });
copyFileSync(FIXTURE, path.join(mediaRoot, "chan", "v.mp4"));
writeFileSync(path.join(mediaRoot, "chan", "plain.bin"), Buffer.from("0123456789"));

const mk = (mr: string | undefined = mediaRoot, unset = false) => {
  const app = createApp(openStore(":memory:"), TOKEN, () => {}, { mediaRoot: unset ? undefined : mr });
  return (p: string, init: RequestInit = {}) => app.request(p, { ...init, headers: { ...auth, ...(init.headers as object) } });
};
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

// ---- mp4 patching ----

function findBox(b: Buffer, type: string, from = 0, to = b.length): number {
  let o = from;
  while (o + 8 <= to) {
    const sz = b.readUInt32BE(o);
    if (b.toString("latin1", o + 4, o + 8) === type) return o;
    if (sz < 8) break;
    o += sz;
  }
  return -1;
}

test("fixture has the Ganymede layout (empty duration, no mehd)", () => {
  const moov = findBox(original, "moov");
  assert.ok(moov >= 0);
  const mvhd = findBox(original, "mvhd", moov + 8);
  assert.equal(original.readUInt32BE(mvhd + 8 + 16), 0);
  assert.ok(findBox(original, "sidx") > 0);
});

test("patchMp4Header sets durations, adds mehd, keeps layout", () => {
  const r = patchMp4Header(original.subarray(0, 4 * 1024 * 1024));
  assert.ok(r, "patched");
  assert.ok(Math.abs(r.durationSec - 12) < 0.2, `duration ${r.durationSec}`);
  const moov = findBox(original, "moov");
  const moovEnd = moov + original.readUInt32BE(moov);
  assert.equal(r.bytes.length, moovEnd);
  assert.ok(r.mehd);
  const p = r.bytes;
  const mvhd = findBox(p, "mvhd", moov + 8);
  const ts = p.readUInt32BE(mvhd + 8 + 12);
  assert.ok(Math.abs(p.readUInt32BE(mvhd + 8 + 16) / ts - 12) < 0.2);
  const mvex = findBox(p, "mvex", moov + 8, moovEnd);
  const mvexEnd = mvex + p.readUInt32BE(mvex);
  const mehd = findBox(p, "mehd", mvex + 8, mvexEnd);
  assert.ok(mehd > 0);
  assert.equal(p.readUInt32BE(mehd), 20);
  assert.ok(Math.abs(Number(p.readBigUInt64BE(mehd + 12)) / ts - 12) < 0.2);
  assert.equal(findBox(p, "free", mvexEnd, moovEnd), mvexEnd);
  // tkhd durations are set for every track
  let o = moov + 8;
  let traks = 0;
  while (o < moovEnd) {
    const sz = p.readUInt32BE(o);
    if (p.toString("latin1", o + 4, o + 8) === "trak") {
      traks++;
      const tkhd = findBox(p, "tkhd", o + 8, o + sz);
      assert.ok(p.readUInt32BE(tkhd + 8 + 20) / ts > 11);
    }
    o += sz;
  }
  assert.equal(traks, 2);
  // everything before moov is unchanged; input buffer was not mutated
  assert.ok(p.subarray(0, moov).equals(original.subarray(0, moov)));
  assert.equal(original.readUInt32BE(findBox(original, "mvhd", moov + 8) + 24), 0);
});

test("patchMp4Header: unchanged when no sidx, duration already set, or garbage", () => {
  const moov = findBox(original, "moov");
  assert.equal(patchMp4Header(original.subarray(0, moov + original.readUInt32BE(moov))), null); // no sidx
  const r = patchMp4Header(original)!;
  assert.equal(patchMp4Header(Buffer.concat([r.bytes, original.subarray(r.bytes.length)])), null); // already set
  assert.equal(patchMp4Header(Buffer.from("not an mp4 at all, really")), null);
  assert.equal(patchMp4Header(Buffer.alloc(0)), null);
});

test("patchMp4Header: sets durations but no mehd when udta does not follow mvex", () => {
  const b = Buffer.from(original);
  const moov = findBox(b, "moov");
  const moovEnd = moov + b.readUInt32BE(moov);
  const mvex = findBox(b, "mvex", moov + 8, moovEnd);
  const udta = mvex + b.readUInt32BE(mvex);
  assert.equal(b.toString("latin1", udta + 4, udta + 8), "udta");
  b.write("skip", udta + 4, "latin1"); // no udta directly after mvex any more
  const r = patchMp4Header(b)!;
  assert.ok(r && !r.mehd);
  const mvhd = findBox(r.bytes, "mvhd", moov + 8);
  assert.ok(r.bytes.readUInt32BE(mvhd + 8 + 16) > 0);
  assert.equal(r.bytes.length, moovEnd);
});

const isFragment = (b: Buffer, at: number) => b.toString("latin1", at + 4, at + 8) === "moof";

test("patchMp4Header: repairs an index that leaves out a fragment", () => {
  const last = readIndex(original)[0].positions.length - 1;
  assert.ok(last >= 3);
  for (const drop of [1, 2, last]) {
    const broken = withBrokenIndex(original, drop);
    assert.equal(readIndex(broken)[0].positions.every((p) => isFragment(broken, p)), drop === last);
    const r = patchMp4Header(broken)!;
    assert.ok(r.indexRepaired && r.mehd);
    const fixed = Buffer.concat([r.bytes, broken.subarray(r.bytes.length)]);
    assert.equal(fixed.length, original.length);
    const [video, audio] = readIndex(fixed);
    assert.deepEqual(video.positions, audio.positions.filter((_, i) => i !== drop));
    assert.ok(video.positions.every((p) => isFragment(fixed, p)));
    assert.ok(Math.abs(r.durationSec - 12) < 0.2);
    // Nothing left to do the second time
    assert.equal(patchMp4Header(fixed), null);
  }
});

test("patchMp4Header: a right index, or one it can't match, stays as it is", () => {
  assert.equal(patchMp4Header(original)!.indexRepaired, false);
  const first = withBrokenIndex(original, 0); // no entry before the gap to add it to
  assert.equal(patchMp4Header(first)!.indexRepaired, false);
  const odd = withBrokenIndex(original, 2);
  const { refs } = readIndex(odd)[0];
  odd.writeUInt32BE(odd.readUInt32BE(refs + 12) + 1, refs + 12); // a size that no fragment has
  assert.equal(patchMp4Header(odd)!.indexRepaired, false);
});

// ---- route ----

const body = async (r: Response) => Buffer.from(await r.arrayBuffer());
const URL_MP4 = `${P}chan/v.mp4`;
const patchedFull = (() => {
  const r = patchMp4Header(original)!;
  return Buffer.concat([r.bytes, original.subarray(r.bytes.length)]);
})();

test("media: serves the repaired index", async () => {
  const broken = withBrokenIndex(original, 2);
  writeFileSync(path.join(mediaRoot, "chan", "broken.mp4"), broken);
  const got = await body(await mk()(`${P}chan/broken.mp4`));
  assert.equal(got.length, broken.length);
  for (const t of readIndex(got)) assert.ok(t.positions.every((p) => isFragment(got, p)));
  const firstFragment = readIndex(original)[0].positions[0];
  assert.ok(got.subarray(firstFragment).equals(original.subarray(firstFragment)));
});

test("media: needs token", async () => {
  const app = createApp(openStore(":memory:"), TOKEN, () => {}, { mediaRoot });
  assert.equal((await app.request(URL_MP4)).status, 401);
});

test("media: MEDIA_ROOT unset gives 404", async () => {
  const req = mk(undefined, true);
  assert.equal((await req(URL_MP4)).status, 404);
});

test("media: full file is patched, same size, tail identical", async () => {
  const req = mk();
  const r = await req(URL_MP4);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("accept-ranges"), "bytes");
  assert.equal(r.headers.get("content-type"), "video/mp4");
  assert.equal(r.headers.get("content-length"), String(original.length));
  assert.equal(r.headers.get("cache-control"), "private, max-age=3600");
  assert.ok(r.headers.get("etag") && r.headers.get("last-modified"));
  const b = await body(r);
  assert.equal(b.length, original.length);
  assert.ok(b.equals(patchedFull));
  assert.ok(!b.equals(original));
  const moov = findBox(original, "moov");
  const end = moov + original.readUInt32BE(moov);
  assert.ok(b.subarray(end).equals(original.subarray(end)));
});

test("media: ranges (start, middle, open-ended, suffix, spanning patch boundary)", async () => {
  const req = mk();
  const moov = findBox(original, "moov");
  const boundary = moov + original.readUInt32BE(moov);
  const cases: [string, number, number][] = [
    ["bytes=0-99", 0, 99],
    ["bytes=1000-1999", 1000, 1999],
    [`bytes=${boundary - 50}-${boundary + 49}`, boundary - 50, boundary + 49],
    [`bytes=${boundary}-`, boundary, original.length - 1],
    ["bytes=-500", original.length - 500, original.length - 1],
    [`bytes=100-${original.length + 1000}`, 100, original.length - 1],
    ["bytes=0-0", 0, 0],
  ];
  for (const [h, s, e] of cases) {
    const r = await req(URL_MP4, { headers: { Range: h } });
    assert.equal(r.status, 206, h);
    assert.equal(r.headers.get("content-range"), `bytes ${s}-${e}/${original.length}`, h);
    assert.equal(r.headers.get("content-length"), String(e - s + 1), h);
    assert.ok((await body(r)).equals(patchedFull.subarray(s, e + 1)), h);
  }
});

test("media: unsatisfiable ranges give 416; garbage Range is ignored", async () => {
  const req = mk();
  for (const h of [`bytes=${original.length}-`, `bytes=${original.length + 5}-${original.length + 10}`, "bytes=-0"]) {
    const r = await req(URL_MP4, { headers: { Range: h } });
    assert.equal(r.status, 416, h);
    assert.equal(r.headers.get("content-range"), `bytes */${original.length}`);
    await r.arrayBuffer();
  }
  for (const h of ["bytes=5-2", "items=0-1", "bytes=0-1,5-6", "bytes=abc"]) {
    const r = await req(`${P}chan/plain.bin`, { headers: { Range: h } });
    assert.equal(r.status, 200, h);
    assert.equal((await body(r)).toString(), "0123456789");
  }
});

test("media: HEAD has headers and no body", async () => {
  const req = mk();
  const r = await req(URL_MP4, { method: "HEAD" });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-length"), String(original.length));
  assert.equal((await body(r)).length, 0);
  const r2 = await req(URL_MP4, { method: "HEAD", headers: { Range: "bytes=10-19" } });
  assert.equal(r2.status, 206);
  assert.equal(r2.headers.get("content-length"), "10");
  assert.equal((await body(r2)).length, 0);
});

test("media: If-Range match gives 206, mismatch gives full 200", async () => {
  const req = mk();
  const head = await req(URL_MP4, { method: "HEAD" });
  const etag = head.headers.get("etag")!;
  const lm = head.headers.get("last-modified")!;
  for (const v of [etag, lm]) {
    const r = await req(URL_MP4, { headers: { Range: "bytes=0-9", "If-Range": v } });
    assert.equal(r.status, 206, v);
    await r.arrayBuffer();
  }
  for (const v of ['"nope"', "Wed, 01 Jan 2020 00:00:00 GMT"]) {
    const r = await req(URL_MP4, { headers: { Range: "bytes=0-9", "If-Range": v } });
    assert.equal(r.status, 200, v);
    assert.equal((await body(r)).length, original.length);
  }
});

test("media: content types and non-mp4 files are served as-is", async () => {
  const req = mk();
  writeFileSync(path.join(mediaRoot, "chan", "a.json"), '{"x":1}');
  writeFileSync(path.join(mediaRoot, "chan", "a.jpg"), "jpgdata");
  writeFileSync(path.join(mediaRoot, "chan", "a.png"), "pngdata");
  for (const [f, t] of [["a.json", "application/json"], ["a.jpg", "image/jpeg"], ["a.png", "image/png"], ["plain.bin", "application/octet-stream"]]) {
    const r = await req(`${P}chan/${f}`);
    assert.equal(r.status, 200, f);
    assert.equal(r.headers.get("content-type"), t);
    await r.arrayBuffer();
  }
});

test("media: missing file, directory and bare prefix give 404", async () => {
  const req = mk();
  for (const p of [`${P}chan/nope.mp4`, `${P}chan`, `${P}chan/`, P]) {
    const r = await req(p);
    assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
    assert.notEqual(r.status, 200);
    await r.arrayBuffer();
  }
  assert.equal((await req(`${P}chan/nope.mp4`)).status, 404);
  assert.equal((await req(`${P}chan`)).status, 404);
});

test("media: path traversal and bad paths are rejected", async () => {
  const req = mk();
  const bad = [
    "..%2Foutside-secret.txt",
    "chan%2F..%2F..%2Foutside-secret.txt",
    "%2e%2e%2foutside-secret.txt",
    "chan/..%5C..%5Coutside-secret.txt",
    "..%5Coutside-secret.txt",
    "chan%5Cv.mp4",
    "..%252Foutside-secret.txt",
    "%2Fetc%2Fpasswd",
    "%2F%2Foutside-secret.txt",
    "C%3A%5Cwindows%5Cwin.ini",
    "chan%2Fv.mp4%00.jpg",
    "%00",
    "chan/%E0%A4%A",
    "../outside-secret.txt",
    "chan/../../outside-secret.txt",
  ];
  for (const p of bad) {
    const r = await req(P + p);
    const text = await r.text();
    assert.notEqual(r.status, 200, p);
    assert.ok(r.status === 400 || r.status === 404, `${p} -> ${r.status}`);
    assert.ok(!text.includes("secret"), p);
  }
});

test("media: aborting a download mid-stream does not break the server", async () => {
  const req = mk();
  const r = await req(URL_MP4);
  const reader = r.body!.getReader();
  await reader.read();
  await reader.cancel();
  const r2 = await req(URL_MP4, { headers: { Range: "bytes=0-9" } });
  assert.equal(r2.status, 206);
  await r2.arrayBuffer();
});
