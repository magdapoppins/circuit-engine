import { describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";

describe("db", () => {
  it("creates the tables", () => {
    const db = openDb(":memory:");
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all();
    expect(names).toEqual(["customers", "items", "ledger", "sources", "webhook_events"]);
    db.close();
  });
});
