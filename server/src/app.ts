import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { timingSafeEqual, createHash } from "node:crypto";
import type { Store, Item } from "./db.js";

const KEY_RE = /^[a-z0-9_-]+:[A-Za-z0-9._~-]{1,200}$/;
const MAX_BODY = 4096;

function tokenMatches(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

export function createApp(store: Store, token: string, log: (line: string) => void = console.log) {
  const app = new Hono();

  app.use("*", async (c, next) => {
    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);
    log(`${c.req.method} ${new URL(c.req.url).pathname} ${c.res.status} ${ms}ms`);
  });

  app.use(
    "*",
    cors({
      origin: "*",
      allowHeaders: ["Authorization", "Content-Type"],
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    }),
  );

  app.get("/health", (c) => c.json({ ok: true }));

  app.use("/v1/*", async (c, next) => {
    const h = c.req.header("Authorization") ?? "";
    const m = /^Bearer (.+)$/.exec(h);
    if (!m || !tokenMatches(m[1], token)) return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  app.get("/v1/progress", (c) => {
    const sinceRaw = c.req.query("since");
    let since: number | undefined;
    if (sinceRaw !== undefined && sinceRaw !== "") {
      if (!/^-?\d+$/.test(sinceRaw)) return c.json({ error: "since must be an integer" }, 400);
      since = Number(sinceRaw);
    }
    const prefix = c.req.query("prefix") || undefined;
    return c.json({ items: store.list(since, prefix) });
  });

  const keyOf = (raw: string): string | null => {
    let key: string;
    try {
      key = decodeURIComponent(raw);
    } catch {
      return null;
    }
    return KEY_RE.test(key) ? key : null;
  };

  app.get("/v1/progress/:key", (c) => {
    const key = keyOf(c.req.param("key"));
    if (!key) return c.json({ error: "invalid key" }, 400);
    const item = store.get(key);
    return item ? c.json(item) : c.json({ error: "not_found" }, 404);
  });

  app.delete("/v1/progress/:key", (c) => {
    const key = keyOf(c.req.param("key"));
    if (!key) return c.json({ error: "invalid key" }, 400);
    store.delete(key);
    return c.body(null, 204);
  });

  const write = async (c: import("hono").Context) => {
    const key = keyOf(c.req.param("key") ?? "");
    if (!key) return c.json({ error: "invalid key" }, 400);
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: "body must be valid JSON" }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return c.json({ error: "body must be a JSON object" }, 400);
    }
    const b = body as Record<string, unknown>;
    if (!isInt(b.position_ms) || b.position_ms < 0) {
      return c.json({ error: "position_ms must be an integer >= 0" }, 400);
    }
    let duration: number | null = null;
    if (b.duration_ms !== undefined && b.duration_ms !== null) {
      if (!isInt(b.duration_ms) || b.duration_ms < 0) {
        return c.json({ error: "duration_ms must be an integer >= 0 or null" }, 400);
      }
      duration = b.duration_ms;
    }
    let watched = false;
    if (b.watched !== undefined && b.watched !== null) {
      if (typeof b.watched !== "boolean") return c.json({ error: "watched must be a boolean" }, 400);
      watched = b.watched;
    }
    let updatedAt = Date.now();
    if (b.updated_at !== undefined && b.updated_at !== null) {
      if (!isInt(b.updated_at) || b.updated_at < 0) {
        return c.json({ error: "updated_at must be an integer (epoch ms)" }, 400);
      }
      updatedAt = b.updated_at;
    }
    let device: string | null = null;
    if (b.device !== undefined && b.device !== null) {
      if (typeof b.device !== "string" || b.device.length > 64) {
        return c.json({ error: "device must be a string of at most 64 characters" }, 400);
      }
      device = b.device;
    }
    const item: Item = { key, position_ms: b.position_ms, duration_ms: duration, watched, updated_at: updatedAt, device };
    const res = store.put(item);
    return c.json({ ...res.item, applied: res.applied });
  };

  const limit = bodyLimit({
    maxSize: MAX_BODY,
    onError: (c) => c.json({ error: "body too large" }, 413),
  });
  app.put("/v1/progress/:key", limit, write);
  app.post("/v1/progress/:key", limit, write);

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    console.error("unhandled error:", err.message);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
