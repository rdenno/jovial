import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { timingSafeEqual, createHash } from "node:crypto";
import type { Store, Item } from "./db.js";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { createMediaHandler, statMediaFile } from "./media.js";
import { isQuality, type Transcoder } from "./transcode.js";
import { deleteGanymedeVod, type GanymedeConfig } from "./ganymede.js";
import type { SkipService } from "./skips.js";
import { YT_ID_RE, YoutubeDeleteError, type YoutubeIndex } from "./youtube.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KEY_RE = /^[a-z0-9_-]+:[A-Za-z0-9._~-]{1,200}$/;
const MAX_BODY = 4096;

function tokenMatches(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

export function createApp(
  store: Store,
  token: string,
  log: (line: string) => void = console.log,
  opts: {
    mediaRoot?: string;
    ganymede?: GanymedeConfig;
    transcoder?: Transcoder;
    /** YouTube library: the scanner/index (it knows YOUTUBE_ROOT) and whether DELETE is enabled (YOUTUBE_DELETE=1). */
    youtube?: { index: YoutubeIndex; allowDelete?: boolean };
    /** Finds silent / idle sections in the background. */
    skips?: SkipService;
  } = {},
) {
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

  // Media and lower qualities, per source: /v1/media/<source>/<path> and /v1/hls/<source>/<path>/<quality>/...
  const roots: Record<string, string | undefined> = { ganymede: opts.mediaRoot, youtube: opts.youtube?.index.root };
  const ganymede = opts.ganymede && opts.ganymede.url && opts.ganymede.apiKey ? opts.ganymede : undefined;
  const transcoder = opts.transcoder && Object.values(roots).some(Boolean) ? opts.transcoder : undefined;

  for (const [source, root] of Object.entries(roots)) {
    app.on(["GET", "HEAD"], `/v1/media/${source}/*`, createMediaHandler(root, `/v1/media/${source}/`));

    // Lower qualities as HLS: /v1/hls/<source>/<media path>/<360p|audio>/index.m3u8 and .../<n>.ts
    const hlsPrefix = `/v1/hls/${source}/`;
    app.get(`${hlsPrefix}*`, async (c) => {
      if (!transcoder || !root) return c.json({ error: "not_found" }, 404);
      const rest = new URL(c.req.url).pathname.slice(hlsPrefix.length);
      const m = /^(.+)\/([^/]+)\/(index\.m3u8|(\d{1,7})\.ts)$/.exec(rest);
      if (!m || !isQuality(m[2])) return c.json({ error: "not_found" }, 404);
      const media = await statMediaFile(root, m[1]);
      if (media === "invalid") return c.json({ error: "invalid_path" }, 400);
      if (media === "missing") return c.json({ error: "not_found" }, 404);
      if (m[4] === undefined) {
        const playlist = await transcoder.playlist(media);
        if (!playlist) return c.json({ error: "duration_unknown" }, 422);
        return c.body(playlist, 200, {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": "private, no-cache",
        });
      }
      let seg: string | null;
      try {
        seg = await transcoder.segment(media, m[2], Number(m[4]));
      } catch (e) {
        return c.json({ error: "transcode_failed", message: (e as Error).message.slice(0, 200) }, 503);
      }
      if (!seg) return c.json({ error: "not_found" }, 404);
      const size = (await stat(seg)).size;
      return new Response(Readable.toWeb(createReadStream(seg)) as ReadableStream, {
        status: 200,
        headers: { "Content-Type": "video/mp2t", "Content-Length": String(size), "Cache-Control": "private, max-age=600" },
      });
    });
  }

  app.get("/v1/capabilities", (c) =>
    c.json({
      delete: !!ganymede,
      media: !!opts.mediaRoot,
      transcode: !!transcoder,
      qualities: transcoder ? ["360p", "audio"] : [],
      youtube: !!yt,
      youtubeDelete: !!yt && !!opts.youtube?.allowDelete,
      skips: !!opts.skips,
    }),
  );

  // Silent / idle sections the players offer to skip
  app.get("/v1/skips/:key", async (c) => {
    if (!opts.skips) return c.json({ error: "not_found" }, 404);
    const key = keyOf(c.req.param("key"));
    if (!key) return c.json({ error: "invalid key" }, 400);
    const res = await opts.skips.get(key);
    return res ? c.json({ key, ...res }, 200, { "Cache-Control": "no-cache" }) : c.json({ error: "not_found" }, 404);
  });

  // YouTube library (files from Pinchflat / yt-dlp, indexed by youtube.ts)
  const yt = opts.youtube?.index;
  const ytOff = (c: import("hono").Context) => c.json({ error: "not_found" }, 404);

  app.get("/v1/sources/youtube/channels", (c) => (yt ? c.json({ items: yt.channels() }) : ytOff(c)));

  app.get("/v1/sources/youtube/videos", (c) => {
    if (!yt) return ytOff(c);
    const intParam = (name: string, def: number): number | null => {
      const raw = c.req.query(name);
      if (raw === undefined || raw === "") return def;
      return /^\d{1,9}$/.test(raw) ? Number(raw) : null;
    };
    const limitRaw = intParam("limit", 50);
    const offset = intParam("offset", 0);
    if (limitRaw === null) return c.json({ error: "limit must be an integer" }, 400);
    if (offset === null) return c.json({ error: "offset must be an integer >= 0" }, 400);
    const limit = Math.min(200, Math.max(1, limitRaw));
    return c.json(yt.list({ channel: c.req.query("channel") || undefined, q: c.req.query("q")?.trim() || undefined, limit, offset }));
  });

  app.get("/v1/sources/youtube/videos/:id", (c) => {
    if (!yt) return ytOff(c);
    const v = YT_ID_RE.test(c.req.param("id")) ? yt.get(c.req.param("id")) : null;
    return v ? c.json(v) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/sources/youtube/rescan", (c) => {
    if (!yt) return ytOff(c);
    return c.json({ started: yt.rescan() }, 202);
  });

  app.delete("/v1/vods/youtube/:id", async (c) => {
    const id = c.req.param("id");
    if (!YT_ID_RE.test(id)) return c.json({ error: "invalid id" }, 400);
    if (!yt || !opts.youtube?.allowDelete) return c.json({ error: "delete_not_configured" }, 501);
    try {
      if (!(await yt.remove(id))) {
        log(`delete youtube ${id}: not_found`);
        return c.json({ error: "not_found" }, 404);
      }
    } catch (e) {
      if (e instanceof YoutubeDeleteError) {
        log(`delete youtube ${id}: failed (${e.code} on ${e.relPath || "YOUTUBE_ROOT"}): ${e.message}`);
        return c.json({ error: "delete_failed", code: e.code, path: e.relPath, message: e.message }, 500);
      }
      log(`delete youtube ${id}: failed (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      return c.json({ error: "delete_failed", message: "The video's files could not be deleted." }, 500);
    }
    store.delete(`youtube:${id}`);
    opts.skips?.delete(`youtube:${id}`);
    log(`delete youtube ${id}: deleted`);
    return c.body(null, 204);
  });

  app.delete("/v1/vods/ganymede/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) return c.json({ error: "invalid id" }, 400);
    if (!ganymede) return c.json({ error: "delete_not_configured" }, 501);
    const res = await deleteGanymedeVod(ganymede, id);
    if (res.ok) {
      store.delete(`ganymede:${id}`);
      opts.skips?.delete(`ganymede:${id}`);
      log(`delete vod ${id}: deleted`);
      return c.body(null, 204);
    }
    if (res.kind === "not_found") {
      log(`delete vod ${id}: not_found`);
      return c.json({ error: "not_found" }, 404);
    }
    if (res.kind === "auth_failed") {
      log(`delete vod ${id}: ganymede_auth_failed (${res.status})`);
      return c.json({ error: "ganymede_auth_failed" }, 502);
    }
    log(`delete vod ${id}: ganymede_error status=${res.status ?? "none"}`);
    return c.json({ error: "ganymede_error", status: res.status, message: res.message }, 502);
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    console.error("unhandled error:", err.message);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
