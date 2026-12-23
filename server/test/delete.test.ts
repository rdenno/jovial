import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { openStore } from "../src/db.js";

const TOKEN = "test-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
const ID = "5e640a5e-f57b-11f1-9bb8-9e5ec532d3d3";
const KEY = `ganymede:${ID}`;
const API_KEY = "secret-ganymede-key";

interface Seen { method?: string; url?: string; auth?: string }

// Mock Ganymede: behaviour chosen per test via `mode`.
let mode: "ok" | "404" | "403" | "401" | "500" | "hang" = "ok";
let seen: Seen[] = [];
const sockets = new Set<import("node:net").Socket>();
const mock = http.createServer((req, res) => {
  seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
  if (mode === "hang") return; // never answer
  const status = mode === "ok" ? 200 : Number(mode);
  res.statusCode = status;
  res.end(status === 500 ? `boom ${API_KEY}` : "{}");
});
mock.on("connection", (s) => {
  sockets.add(s);
  s.on("close", () => sockets.delete(s));
});
await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
after(() => {
  for (const s of sockets) s.destroy();
  mock.close();
});

function setup(opts: { configured?: boolean; timeoutMs?: number; media?: boolean } = {}) {
  const store = openStore(":memory:");
  const lines: string[] = [];
  const app = createApp(store, TOKEN, (l) => lines.push(l), {
    mediaRoot: opts.media ? "." : undefined,
    ganymede: opts.configured === false ? undefined : { url: mockUrl, apiKey: API_KEY, timeoutMs: opts.timeoutMs },
  });
  store.put({ key: KEY, position_ms: 5, duration_ms: 10, watched: false, updated_at: 1, device: "web" });
  const del = (id = ID, headers: Record<string, string> = auth) =>
    app.request(`/v1/vods/ganymede/${id}`, { method: "DELETE", headers });
  return { store, lines, del, app };
}
const reset = (m: typeof mode) => {
  mode = m;
  seen = [];
};

test("delete: success calls Ganymede correctly and removes the progress row", async () => {
  reset("ok");
  const { store, del, lines } = setup();
  const r = await del();
  assert.equal(r.status, 204);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "DELETE");
  assert.equal(seen[0].url, `/api/v1/vod/${ID}?delete_files=true`);
  assert.equal(seen[0].auth, `Bearer ${API_KEY}`);
  assert.equal(store.get(KEY) ?? null, null);
  assert.ok(lines.some((l) => l.includes(ID) && l.includes("deleted")));
  assert.ok(!lines.some((l) => l.includes(API_KEY)));
});

test("delete: Ganymede 404 gives 404 and keeps nothing special", async () => {
  reset("404");
  const { del } = setup();
  const r = await del();
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: "not_found" });
});

test("delete: Ganymede 403 and 401 give 502 ganymede_auth_failed", async () => {
  for (const m of ["403", "401"] as const) {
    reset(m);
    const { del, store } = setup();
    const r = await del();
    assert.equal(r.status, 502, m);
    assert.deepEqual(await r.json(), { error: "ganymede_auth_failed" });
    assert.ok(store.get(KEY), "progress row kept on failure");
  }
});

test("delete: Ganymede 500 gives 502 ganymede_error without leaking the key", async () => {
  reset("500");
  const { del, store, lines } = setup();
  const r = await del();
  assert.equal(r.status, 502);
  const body = (await r.json()) as { error: string; status: number | null; message: string };
  assert.equal(body.error, "ganymede_error");
  assert.equal(body.status, 500);
  assert.equal(typeof body.message, "string");
  assert.ok(!JSON.stringify(body).includes(API_KEY));
  assert.ok(!lines.some((l) => l.includes(API_KEY)));
  assert.ok(store.get(KEY));
});

test("delete: timeout gives 502 ganymede_error with status null", async () => {
  reset("hang");
  const { del } = setup({ timeoutMs: 150 });
  const r = await del();
  assert.equal(r.status, 502);
  const body = (await r.json()) as { error: string; status: number | null; message: string };
  assert.equal(body.error, "ganymede_error");
  assert.equal(body.status, null);
  assert.match(body.message, /did not answer/);
});

test("delete: unreachable Ganymede gives 502 ganymede_error", async () => {
  const store = openStore(":memory:");
  const app = createApp(store, TOKEN, () => {}, { ganymede: { url: "http://127.0.0.1:1", apiKey: API_KEY, timeoutMs: 2000 } });
  const r = await app.request(`/v1/vods/ganymede/${ID}`, { method: "DELETE", headers: auth });
  assert.equal(r.status, 502);
  const body = (await r.json()) as { error: string; status: number | null };
  assert.equal(body.error, "ganymede_error");
  assert.equal(body.status, null);
});

test("delete: not configured gives 501", async () => {
  reset("ok");
  const { del } = setup({ configured: false });
  const r = await del();
  assert.equal(r.status, 501);
  assert.deepEqual(await r.json(), { error: "delete_not_configured" });
  assert.equal(seen.length, 0);
});

test("delete: bad id gives 400 and never reaches Ganymede", async () => {
  reset("ok");
  const { del } = setup();
  for (const id of ["nope", "5e640a5e-f57b-11f1-9bb8", "..%2F..%2Fetc", `${ID}x`]) {
    assert.equal((await del(id)).status, 400, id);
  }
  assert.equal(seen.length, 0);
});

test("delete: no token gives 401", async () => {
  reset("ok");
  const { del } = setup();
  const r = await del(ID, {});
  assert.equal(r.status, 401);
  assert.equal(seen.length, 0);
});

test("capabilities", async () => {
  const get = (app: ReturnType<typeof setup>["app"], headers = auth) => app.request("/v1/capabilities", { headers });
  const full = setup({ media: true });
  assert.deepEqual(await (await get(full.app)).json(), { delete: true, media: true, transcode: false, qualities: [], youtube: false, youtubeDelete: false, skips: false });
  const none = setup({ configured: false });
  assert.deepEqual(await (await get(none.app)).json(), { delete: false, media: false, transcode: false, qualities: [], youtube: false, youtubeDelete: false, skips: false });
  assert.equal((await get(none.app, {})).status, 401);
});
