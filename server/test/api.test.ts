import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { openStore } from "../src/db.js";

const TOKEN = "test-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
const K = "ganymede:5e640a5e-f57b-11f1-9bb8-9e5ec532d3d3";

function setup() {
  const app = createApp(openStore(":memory:"), TOKEN, () => {});
  const req = (path: string, init: RequestInit = {}) => app.request(path, init);
  return { app, req };
}
const putJson = (body: unknown, headers: Record<string, string> = {}, method = "PUT") => ({
  method,
  headers: { ...auth, "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

test("health needs no token", async () => {
  const { req } = setup();
  const r = await req("/health");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});

test("auth: missing and wrong token give 401", async () => {
  const { req } = setup();
  for (const headers of [{}, { Authorization: "Bearer nope" }, { Authorization: TOKEN }]) {
    const r = await req("/v1/progress", { headers });
    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), { error: "unauthorized" });
  }
});

test("CORS is open", async () => {
  const { req } = setup();
  const r = await req("/v1/progress", {
    method: "OPTIONS",
    headers: { Origin: "http://x", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization" },
  });
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.match(r.headers.get("access-control-allow-headers") ?? "", /authorization/i);
});

test("PUT/GET round trip", async () => {
  const { req } = setup();
  const put = await req(`/v1/progress/${encodeURIComponent(K)}`, putJson({ position_ms: 1000, duration_ms: 5000, watched: false, updated_at: 100, device: "android" }));
  assert.equal(put.status, 200);
  assert.deepEqual(await put.json(), { key: K, position_ms: 1000, duration_ms: 5000, watched: false, updated_at: 100, device: "android", applied: true });
  const get = await req(`/v1/progress/${encodeURIComponent(K)}`, { headers: auth });
  assert.deepEqual(await get.json(), { key: K, position_ms: 1000, duration_ms: 5000, watched: false, updated_at: 100, device: "android" });
  const missing = await req("/v1/progress/ganymede:nope", { headers: auth });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "not_found" });
});

test("server clock used when updated_at omitted", async () => {
  const { req } = setup();
  const before = Date.now();
  const r = await req(`/v1/progress/${encodeURIComponent(K)}`, putJson({ position_ms: 1 }));
  const j = (await r.json()) as { updated_at: number; watched: boolean; duration_ms: null; device: null };
  assert.ok(j.updated_at >= before);
  assert.equal(j.watched, false);
  assert.equal(j.duration_ms, null);
  assert.equal(j.device, null);
});

test("LWW: older write is ignored with applied:false", async () => {
  const { req } = setup();
  const url = `/v1/progress/${encodeURIComponent(K)}`;
  await req(url, putJson({ position_ms: 2000, updated_at: 200, device: "web" }));
  const old = await req(url, putJson({ position_ms: 500, updated_at: 100, device: "android" }));
  const oj = (await old.json()) as Record<string, unknown>;
  assert.equal(oj.applied, false);
  assert.equal(oj.position_ms, 2000);
  assert.equal(oj.updated_at, 200);
  assert.equal(oj.device, "web");
  const newer = await req(url, putJson({ position_ms: 3000, updated_at: 300 }));
  assert.equal(((await newer.json()) as { applied: boolean }).applied, true);
  const get = await req(url, { headers: auth });
  assert.equal(((await get.json()) as { position_ms: number }).position_ms, 3000);
});

test("since and prefix filters, newest first", async () => {
  const { req } = setup();
  for (const [k, t] of [["ganymede:a", 100], ["ganymede:b", 300], ["youtube:c", 200]] as const) {
    await req(`/v1/progress/${encodeURIComponent(k)}`, putJson({ position_ms: 1, updated_at: t }));
  }
  const keys = async (q: string) => (((await (await req(`/v1/progress${q}`, { headers: auth })).json()) as { items: { key: string }[] }).items.map((i) => i.key));
  assert.deepEqual(await keys(""), ["ganymede:b", "youtube:c", "ganymede:a"]);
  assert.deepEqual(await keys("?since=100"), ["ganymede:b", "youtube:c"]);
  assert.deepEqual(await keys("?prefix=ganymede:"), ["ganymede:b", "ganymede:a"]);
  assert.deepEqual(await keys("?since=150&prefix=ganymede%3A"), ["ganymede:b"]);
  const bad = await req("/v1/progress?since=abc", { headers: auth });
  assert.equal(bad.status, 400);
});

test("POST accepts text/plain JSON (sendBeacon)", async () => {
  const { req } = setup();
  const r = await req(`/v1/progress/${encodeURIComponent(K)}`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ position_ms: 42, updated_at: 7 }),
  });
  assert.equal(r.status, 200);
  const j = (await r.json()) as { position_ms: number; applied: boolean };
  assert.equal(j.position_ms, 42);
  assert.equal(j.applied, true);
});

test("DELETE returns 204 and removes the item", async () => {
  const { req } = setup();
  const url = `/v1/progress/${encodeURIComponent(K)}`;
  await req(url, putJson({ position_ms: 1 }));
  const d = await req(url, { method: "DELETE", headers: auth });
  assert.equal(d.status, 204);
  assert.equal((await req(url, { headers: auth })).status, 404);
  assert.equal((await req(url, { method: "DELETE", headers: auth })).status, 204);
});

test("bad key gives 400", async () => {
  const { req } = setup();
  for (const k of ["nocolon", "UPPER:abc", "ganymede:", "ganymede:a%20b", "ganymede:" + "x".repeat(201)]) {
    const r = await req(`/v1/progress/${k}`, putJson({ position_ms: 1 }));
    assert.equal(r.status, 400, k);
    assert.equal(typeof ((await r.json()) as { error: string }).error, "string");
  }
  assert.equal((await req("/v1/progress/nocolon", { headers: auth })).status, 400);
});

test("validation errors give 400", async () => {
  const { req } = setup();
  const url = `/v1/progress/${encodeURIComponent(K)}`;
  for (const body of [{}, { position_ms: -1 }, { position_ms: 1.5 }, { position_ms: 1, watched: "yes" }, { position_ms: 1, duration_ms: -3 }, { position_ms: 1, device: "x".repeat(65) }]) {
    assert.equal((await req(url, putJson(body))).status, 400, JSON.stringify(body));
  }
  const notJson = await req(url, { method: "PUT", headers: auth, body: "{oops" });
  assert.equal(notJson.status, 400);
});

test("body over 4 KB is rejected", async () => {
  const { req } = setup();
  const r = await req(`/v1/progress/${encodeURIComponent(K)}`, putJson({ position_ms: 1, device: "x", pad: "y".repeat(5000) }));
  assert.equal(r.status, 413);
});

test("URL-encoded and raw colon keys address the same item", async () => {
  const { req } = setup();
  await req("/v1/progress/youtube%3Aabc_DEF-1.2~", putJson({ position_ms: 9 }));
  const raw = await req("/v1/progress/youtube:abc_DEF-1.2~", { headers: auth });
  assert.equal(raw.status, 200);
  assert.equal(((await raw.json()) as { key: string }).key, "youtube:abc_DEF-1.2~");
});
