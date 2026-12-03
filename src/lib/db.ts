import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  api_key TEXT NOT NULL UNIQUE,
  email TEXT,
  creem_customer_id TEXT,
  creem_account_id TEXT
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  kind TEXT NOT NULL,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL,
  verdict_json TEXT,
  charged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  item_id TEXT REFERENCES items(id),
  kind TEXT NOT NULL CHECK (kind IN ('debit','reverse','topup')),
  amount INTEGER NOT NULL,
  creem_tx_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id),
  url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  fields_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS items_customer ON items(customer_id, created_at);
CREATE INDEX IF NOT EXISTS ledger_customer ON ledger(customer_id, created_at);
CREATE INDEX IF NOT EXISTS sources_item ON sources(item_id);
`;

// After the tables: a database made by the first scaffold has no customers.email yet.
const INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS customers_email ON customers(email);
-- One debit and one reversal per item: the second insert is ignored, so a retry cannot double-book.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_item_kind ON ledger(item_id, kind) WHERE item_id IS NOT NULL;
`;

export type Db = Database.Database;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  const columns = db.prepare("SELECT name FROM pragma_table_info('customers')").all() as { name: string }[];
  if (!columns.some((column) => column.name === "email")) db.exec("ALTER TABLE customers ADD COLUMN email TEXT");
  db.exec(INDEXES);
  return db;
}

// Survives Next.js dev reloads.
const store = globalThis as unknown as { partsDeskDb?: Db };

export function getDb(): Db {
  store.partsDeskDb ??= openDb(process.env.DATABASE_PATH || resolve(process.cwd(), "data/app.db"));
  return store.partsDeskDb;
}
