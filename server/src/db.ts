import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface Item {
  key: string;
  position_ms: number;
  duration_ms: number | null;
  watched: boolean;
  updated_at: number;
  device: string | null;
}

interface Row {
  key: string;
  position_ms: number;
  duration_ms: number | null;
  watched: number;
  updated_at: number;
  device: string | null;
}

const toItem = (r: Row): Item => ({
  key: r.key,
  position_ms: r.position_ms,
  duration_ms: r.duration_ms,
  watched: r.watched === 1,
  updated_at: r.updated_at,
  device: r.device,
});

export function openStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`CREATE TABLE IF NOT EXISTS progress(
    key TEXT PRIMARY KEY,
    position_ms INTEGER NOT NULL,
    duration_ms INTEGER,
    watched INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    device TEXT
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_progress_updated_at ON progress(updated_at)");
  // YouTube library (filled by the scanner in youtube.ts). Paths are relative to YOUTUBE_ROOT, forward slashes.
  db.exec(`CREATE TABLE IF NOT EXISTS youtube_videos(
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    upload_date TEXT NOT NULL,
    published_at INTEGER NOT NULL,
    duration_sec REAL,
    width INTEGER,
    height INTEGER,
    view_count INTEGER,
    was_live INTEGER NOT NULL DEFAULT 0,
    chapters_json TEXT NOT NULL DEFAULT '[]',
    media_path TEXT NOT NULL,
    thumb_path TEXT,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    info_mtime_ms INTEGER NOT NULL,
    scanned_at INTEGER NOT NULL
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_youtube_channel ON youtube_videos(channel_id, published_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_youtube_published ON youtube_videos(published_at)");

  // Single statement compare-and-write: the update only happens when the incoming write is not older.
  const upsert = db.prepare(`INSERT INTO progress(key, position_ms, duration_ms, watched, updated_at, device)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      position_ms = excluded.position_ms,
      duration_ms = excluded.duration_ms,
      watched = excluded.watched,
      updated_at = excluded.updated_at,
      device = excluded.device
    WHERE excluded.updated_at >= progress.updated_at`);
  const getStmt = db.prepare("SELECT * FROM progress WHERE key = ?");
  const delStmt = db.prepare("DELETE FROM progress WHERE key = ?");

  return {
    db,
    get(key: string): Item | null {
      const r = getStmt.get(key) as Row | undefined;
      return r ? toItem(r) : null;
    },
    put(item: Item): { item: Item; applied: boolean } {
      const res = upsert.run(
        item.key,
        item.position_ms,
        item.duration_ms,
        item.watched ? 1 : 0,
        item.updated_at,
        item.device,
      );
      if (Number(res.changes) > 0) return { item, applied: true };
      return { item: this.get(item.key)!, applied: false };
    },
    delete(key: string) {
      delStmt.run(key);
    },
    list(since?: number, prefix?: string): Item[] {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (since !== undefined) {
        where.push("updated_at > ?");
        args.push(since);
      }
      if (prefix) {
        where.push("substr(key, 1, ?) = ?");
        args.push(prefix.length, prefix);
      }
      const sql = `SELECT * FROM progress${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC, key ASC`;
      return (db.prepare(sql).all(...args) as unknown as Row[]).map(toItem);
    },
    close() {
      db.close();
    },
  };
}

export type Store = ReturnType<typeof openStore>;
