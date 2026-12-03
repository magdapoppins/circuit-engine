import { createHmac, timingSafeEqual } from "node:crypto";
import { getDb, type Db } from "../db";
import { publicMonitorUrl, resolveAddresses, type ResolveAddresses } from "./monitor-url";

const API = "https://api.keenable.ai/v1/monitors";
const EVENT_TYPE = "monitor.page.changed";
const TOLERANCE_SECONDS = 300;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS history_watches (
  id TEXT PRIMARY KEY NOT NULL,
  kit_id TEXT NOT NULL,
  url TEXT NOT NULL,
  signing_secret TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_watches_kit ON history_watches(kit_id);
CREATE TABLE IF NOT EXISTS history_watch_events (
  watch_id TEXT NOT NULL REFERENCES history_watches(id),
  run_id TEXT NOT NULL,
  webhook_event_id TEXT UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('webhook','poll')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (watch_id, run_id)
);`;

export interface KitWatch {
  id: string;
  kitId: string;
  url: string;
  delivery: "webhook" | "poll";
  createdAt: string;
}

export interface KitWatchEvent {
  watchId: string;
  runId: string;
  source: "webhook" | "poll";
  recordedAt: string;
}

export interface MonitorDependencies {
  db?: Db;
  fetch?: typeof fetch;
  resolveAddresses?: ResolveAddresses;
  now?: () => number;
  apiKey?: string;
  /** Empty string explicitly disables webhook registration. */
  appBaseUrl?: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,255}$/.test(value);
}

function base64(value: string): Buffer | undefined {
  if (value.length > 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
  const decoded = Buffer.from(value, "base64");
  const encoded = decoded.toString("base64");
  if (value === encoded || value === encoded.replace(/=+$/, "")) return decoded;
}

function signingKey(secret: unknown): Buffer | undefined {
  if (typeof secret === "string" && secret.startsWith("whsec_")) return base64(secret.slice(6));
}

function webhookUrl(base: string): string {
  try {
    const url = new URL("/api/keenable/monitor", base);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    // Do not surface the configured URL in an error.
  }
  throw new Error("APP_BASE_URL must be an HTTPS URL without credentials");
}

function validSignature(key: Buffer, id: string, timestamp: string, body: Uint8Array, signatures: string): boolean {
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest();
  let valid = false;
  for (const entry of signatures.split(/\s+/)) {
    if (!entry.startsWith("v1,")) continue;
    const signature = base64(entry.slice(3));
    if (signature?.length === expected.length && timingSafeEqual(expected, signature)) valid = true;
  }
  return valid;
}

const WATCH_COLUMNS = `id, kit_id AS kitId, url, created_at AS createdAt,
  CASE WHEN signing_secret IS NULL THEN 'poll' ELSE 'webhook' END AS delivery`;

/** Kit monitor API. Dependencies are injectable so tests never call out or use the app database. */
export function createKitMonitors(deps: MonitorDependencies = {}) {
  const db = deps.db ?? getDb();
  db.exec(SCHEMA);
  const now = deps.now ?? Date.now;
  const resolve = deps.resolveAddresses ?? resolveAddresses;
  const fetcher = deps.fetch ?? fetch;

  // Deliberately do not use requestJson here: provider errors may echo private response data,
  // and a monitor create is not safe to retry after an ambiguous failure.
  async function providerRequest(path: string, body?: unknown): Promise<unknown> {
    const apiKey = deps.apiKey ?? process.env.KEENABLE_API_KEY;
    if (!apiKey) throw new Error("KEENABLE_API_KEY is not set");
    let response: Response;
    try {
      response = await fetcher(`${API}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "X-API-Key": apiKey, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error("Keenable monitor request failed");
    }
    if (!response.ok) throw new Error(`Keenable monitor request failed (HTTP ${response.status})`);
    try {
      return await response.json();
    } catch {
      throw new Error("Invalid Keenable monitor response");
    }
  }

  function record(watchId: string, runId: string, source: KitWatchEvent["source"], webhookId: string | null) {
    const event: KitWatchEvent = { watchId, runId, source, recordedAt: new Date(now()).toISOString() };
    const { changes } = db.prepare(`INSERT INTO history_watch_events
      (watch_id, run_id, webhook_event_id, source, recorded_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`).run(watchId, runId, webhookId, source, event.recordedAt);
    return changes ? event : undefined;
  }

  return {
    async watchKit(kitId: string, datasheetOrProductUrl: string): Promise<KitWatch> {
      if (!kitId.trim() || kitId.length > 256) throw new Error("Invalid kit ID");
      const base = deps.appBaseUrl ?? process.env.APP_BASE_URL;
      const webhook = base ? { url: webhookUrl(base), events: [EVENT_TYPE] } : undefined;
      const url = await publicMonitorUrl(datasheetOrProductUrl, resolve);
      const data = object(await providerRequest("", {
        type: "page",
        page: { url, watch_for: "datasheet revision, product status or specification changes", sensitivity: "meaningful" },
        schedule: { type: "interval", value: "1d" },
        webhook,
      }));
      const id = data?.id;
      const secret = webhook ? object(data?.webhook)?.secret : null;
      if (!identifier(id) || (webhook && !signingKey(secret))) throw new Error("Invalid Keenable monitor response");
      const createdAt = new Date(now()).toISOString();
      db.prepare(`INSERT INTO history_watches (id, kit_id, url, signing_secret, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(id, kitId, url, secret, createdAt);
      return { id, kitId, url, delivery: webhook ? "webhook" : "poll", createdAt };
    },

    listWatches(): KitWatch[] {
      return db.prepare(`SELECT ${WATCH_COLUMNS} FROM history_watches ORDER BY created_at, id`).all() as KitWatch[];
    },

    listWatchEvents(): KitWatchEvent[] {
      return db.prepare(`SELECT watch_id AS watchId, run_id AS runId, source, recorded_at AS recordedAt
        FROM history_watch_events ORDER BY recorded_at, watch_id, run_id`).all() as KitWatchEvent[];
    },

    async pollWatches(): Promise<KitWatchEvent[]> {
      const watches = db.prepare("SELECT id FROM history_watches WHERE signing_secret IS NULL").all() as { id: string }[];
      const added: KitWatchEvent[] = [];
      for (const { id } of watches) {
        const runIds: string[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
          const page = object(await providerRequest(`/${encodeURIComponent(id)}/runs${query}`));
          if (!Array.isArray(page?.data)) throw new Error("Invalid Keenable monitor runs response");
          for (const value of page.data) {
            const run = object(value);
            const changes = object(run?.changes);
            if (identifier(run?.id) && changes?.notified === true && changes.baseline !== true) runIds.push(run.id);
          }
          if (!page.has_more) break;
          if (typeof page.next_cursor !== "string" || !page.next_cursor || cursors.has(page.next_cursor)) {
            throw new Error("Invalid Keenable monitor runs pagination");
          }
          cursor = page.next_cursor;
          cursors.add(cursor);
        } while (cursor);
        db.transaction(() => {
          for (const runId of runIds.reverse()) {
            const addedEvent = record(id, runId, "poll", null);
            if (addedEvent) added.push(addedEvent);
          }
        })();
      }
      return added;
    },

    acceptWebhook(headers: Headers, body: Uint8Array): { status: 200 | 400 | 401 } {
      const id = headers.get("webhook-id");
      const timestamp = headers.get("webhook-timestamp");
      const signatures = headers.get("webhook-signature");
      if (!identifier(id) || !timestamp || !/^\d{1,12}$/.test(timestamp) || !signatures ||
        Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > TOLERANCE_SECONDS) return { status: 401 };

      // Parsing picks a verification key only. Nothing from this event is trusted or written yet.
      let event: Record<string, unknown> | undefined;
      try {
        event = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
      } catch {
        return { status: 400 };
      }
      const data = object(event?.data);
      const watchId = data?.monitor_id;
      if (!identifier(watchId)) return { status: 400 };
      const row = db.prepare("SELECT signing_secret FROM history_watches WHERE id = ?").get(watchId) as
        { signing_secret: string | null } | undefined;
      const key = signingKey(row?.signing_secret);
      if (!key || !validSignature(key, id, timestamp, body, signatures)) return { status: 401 };

      const run = object(data?.run);
      if (event?.id !== id || event?.type !== EVENT_TYPE || !identifier(run?.id) || !object(data?.page)) {
        return { status: 400 };
      }
      record(watchId, run.id, "webhook", id);
      return { status: 200 };
    },
  };
}

export const watchKit = (kitId: string, datasheetOrProductUrl: string) =>
  createKitMonitors().watchKit(kitId, datasheetOrProductUrl);
export const listWatches = () => createKitMonitors().listWatches();
export const listWatchEvents = () => createKitMonitors().listWatchEvents();
export const pollWatches = () => createKitMonitors().pollWatches();
export const acceptMonitorWebhook = (headers: Headers, body: Uint8Array) =>
  createKitMonitors().acceptWebhook(headers, body);
