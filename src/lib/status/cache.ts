// One status per part for 15 minutes.
import { getDb, type Db } from "../db";
import { canonicalMaker, normalize } from "./match";
import type { PartStatus } from "./types";

export const TTL_MS = 15 * 60_000;

const ready = new WeakSet<Db>();

function table(): Db {
  const db = getDb();
  if (!ready.has(db)) {
    db.exec("CREATE TABLE IF NOT EXISTS status_cache (key TEXT PRIMARY KEY, created_at INTEGER NOT NULL, result_json TEXT NOT NULL)");
    ready.add(db);
  }
  return db;
}

export const cacheKey = (mpn: string, manufacturer: string | null) => `${normalize(mpn)}|${manufacturer ? canonicalMaker(manufacturer) : ""}`;

export function cached(key: string, now = Date.now()): PartStatus | null {
  const row = table().prepare("SELECT result_json FROM status_cache WHERE key = ? AND created_at > ?").get(key, now - TTL_MS) as
    | { result_json: string }
    | undefined;
  return row ? (JSON.parse(row.result_json) as PartStatus) : null;
}

export function remember(key: string, status: PartStatus, now = Date.now()): void {
  table().prepare("INSERT OR REPLACE INTO status_cache (key, created_at, result_json) VALUES (?, ?, ?)").run(key, now, JSON.stringify(status));
}
