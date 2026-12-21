import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Miniflare } from "miniflare";
import { denseGrowth, loadConversationGrowth, resetConversationGrowthCacheForTests } from "../services/conversation-growth.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/** GET /admin/conversation-growth: conversations per day since the first one, against real SQLite. */
describe("conversation growth", () => {
  let mf: Miniflare;
  let db: D1Database;
  let shard: D1Database;
  let env: Env;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "conversation-growth", SHARD_A: "conversation-growth-shard" },
    });
    db = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    await applyAllMigrations(db);
    await applyShardMigrations(shard);
    await db.prepare("INSERT INTO organizations (id, name) VALUES ('org_g', 'g'), ('org_big', 'b')").run();
    env = { DB: db } as unknown as Env;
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
    const g = await loadConversationGrowth(env, now);
    expect(g.total).toBe(3);
    expect(g.series).toEqual([
      { date: "2026-11-01", created: 1, total: 1 },
      { date: "2026-11-02", created: 1, total: 2 },
      { date: "2026-11-03", created: 1, total: 3 },
      { date: "2026-11-04", created: 0, total: 3 },
      { date: "2026-11-05", created: 0, total: 3 },
    ]);
  });

  it("counts a moved account where it lives now, once, before and after its old copy is dropped", async () => {
    const add = (on: D1Database, id: string, org: string, at: string) =>
      on.prepare("INSERT INTO conversations (id, organization_id, created_at, updated_at) VALUES (?, ?, ?, ?)").bind(id, org, at, at).run();
    const sharded = { DB: db, SHARD_A: shard } as unknown as Env;
    const now = Date.parse("2026-11-03T18:00:00Z");
    await add(db, "g1", "org_g", "2026-11-01 12:00:00");
    for (const on of [db, shard]) await add(on, "b1", "org_big", "2026-11-01 12:00:00");
    await add(shard, "b2", "org_big", "2026-11-03 12:00:00"); // saved since the move
    await db.prepare("INSERT INTO org_databases (organization_id, binding, state, moved_from) VALUES ('org_big', 'SHARD_A', 'live', 'DB')").run();
    try {
      for (const old of ["kept", "dropped"]) {
        if (old === "dropped") await db.prepare("DELETE FROM conversations WHERE organization_id = 'org_big'").run();
        resetConversationGrowthCacheForTests();
        const g = await loadConversationGrowth(sharded, now);
        expect(g.series.map((p) => p.created), old).toEqual([2, 0, 1]);
        expect(g.total, old).toBe(3);
      }
    } finally {
      await db.prepare("DELETE FROM org_databases").run();
      await shard.prepare("DELETE FROM conversations").run();
    }
  });

  it("is empty with no conversations", async () => {
    expect(await loadConversationGrowth(env)).toEqual({ total: 0, series: [] });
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
    expect((await loadConversationGrowth(env)).total).toBe(1);
    await db.batch([conv("c2", "2026-11-02 12:00:00")]);
    expect((await loadConversationGrowth(env)).total).toBe(1);
  });

  it("keeps a day's count when rows from the future are present", () => {
    const g = denseGrowth([{ d: "2026-11-06", n: 2 }], Date.parse("2026-11-05T18:00:00Z"));
    expect(g.series).toEqual([{ date: "2026-11-06", created: 2, total: 2 }]);
  });
});
