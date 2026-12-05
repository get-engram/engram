import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Miniflare } from "miniflare";
import { denseGrowth, loadConversationGrowth, resetConversationGrowthCacheForTests } from "../services/conversation-growth.js";
import { applyAllMigrations } from "./miniflare.js";

/** GET /admin/conversation-growth: conversations per day since the first one, against real SQLite. */
describe("conversation growth", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "conversation-growth" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    await db.prepare("INSERT INTO organizations (id, name) VALUES ('org_g', 'g')").run();
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    await db.prepare("DELETE FROM conversations").run();
    resetConversationGrowthCacheForTests();
  });

  const conv = (id: string, createdAt: string) =>
    db
      .prepare("INSERT INTO conversations (id, organization_id, created_at, updated_at) VALUES (?, 'org_g', ?, ?)")
      .bind(id, createdAt, createdAt);

  it("counts each day in the admin's timezone, zero-fills the gaps and runs to today", async () => {
    await db.batch([
      conv("c1", "2026-11-01 12:00:00"),
      // 03:00 UTC on the 3rd is still the 2nd at UTC-6; the ISO form counts the same.
      conv("c2", "2026-11-03T03:00:00.000Z"),
      conv("c3", "2026-11-03 12:00:00"),
    ]);
    const now = Date.parse("2026-11-05T18:00:00Z");
    const g = await loadConversationGrowth(db, now);
    expect(g.total).toBe(3);
    expect(g.series).toEqual([
      { date: "2026-11-01", created: 1, total: 1 },
      { date: "2026-11-02", created: 1, total: 2 },
      { date: "2026-11-03", created: 1, total: 3 },
      { date: "2026-11-04", created: 0, total: 3 },
      { date: "2026-11-05", created: 0, total: 3 },
    ]);
  });

  it("is empty with no conversations", async () => {
    expect(await loadConversationGrowth(db)).toEqual({ total: 0, series: [] });
  });

  it("reads the conversations through the covering index, not the table", async () => {
    const plan = await db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT date(created_at, '-6 hours') AS d, COUNT(*) AS n FROM conversations WHERE created_at IS NOT NULL GROUP BY d",
      )
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toMatch(/COVERING INDEX/);
  });

  it("serves the cached figures for ten minutes", async () => {
    await db.batch([conv("c1", "2026-11-01 12:00:00")]);
    expect((await loadConversationGrowth(db)).total).toBe(1);
    await db.batch([conv("c2", "2026-11-02 12:00:00")]);
    expect((await loadConversationGrowth(db)).total).toBe(1);
  });

  it("keeps a day's count when rows from the future are present", () => {
    const g = denseGrowth([{ d: "2026-11-06", n: 2 }], Date.parse("2026-11-05T18:00:00Z"));
    expect(g.series).toEqual([{ date: "2026-11-06", created: 2, total: 2 }]);
  });
});
