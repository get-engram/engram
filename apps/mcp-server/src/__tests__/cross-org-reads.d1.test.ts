import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { reconcileOrgCounters } from "@getengram/db";
import { buildDailyReport } from "../services/daily-report.js";
import { sendWeeklyDigests } from "../cron/weekly-digest.js";
import { loadFastMetrics, loadSlowMetrics, resetAdminMetricsCacheForTests } from "../services/admin-metrics.js";
import { mergeOrgs } from "../routes/merge-orgs.js";
import { admin } from "../routes/admin.js";
import { databaseNamed, orgSlices, OrgDatabaseMissingError } from "../services/shards.js";
import { applyAllMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * engram#394 step 2: the figures that add up every organization read every
 * database, against two real SQLite databases (Miniflare). An organization
 * homed in a shard counts once, from the shard, even while the copy it was
 * moved from still sits in the main database (kept for a week after a move).
 */
describe("cross-organization reads (engram#394), against real SQLite", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "cross-org-main", SHARD_A: "cross-org-shard" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    await applyAllMigrations(main);
    await applyAllMigrations(shard);
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  function makeEnv(extra: Record<string, unknown> = {}): Env {
    return {
      DB: main,
      SHARD_A: shard,
      APP_URL: "https://app.example.test",
      INTERNAL_CRON_SECRET: "internal-cross-org-test",
      UNSUBSCRIBE_HMAC_KEY: "unsubscribe-cross-org-test",
      ...extra,
    } as unknown as Env;
  }

  let seq = 0;

  /** An organization's row, in both databases (the shard keeps its foreign keys until step 4). */
  async function org(id: string, home?: string): Promise<void> {
    for (const db of [main, shard]) {
      await db
        .prepare("INSERT INTO organizations (id, name, email) VALUES (?, ?, ?)")
        .bind(id, id, `${id}@example.com`)
        .run();
    }
    if (home) {
      await main
        .prepare("INSERT INTO org_databases (organization_id, binding, state) VALUES (?, ?, 'live')")
        .bind(id, home)
        .run();
    }
  }

  /** A conversation of `n` messages stored an hour ago, with one chunk. */
  async function stored(db: D1Database, orgId: string, n: number): Promise<string> {
    seq += 1;
    const conv = `conv_x${seq}`;
    const stmts = [
      db
        .prepare(
          `INSERT INTO conversations (id, organization_id, message_count, created_at, updated_at)
           VALUES (?, ?, ?, datetime('now', '-1 hours'), datetime('now', '-1 hours'))`,
        )
        .bind(conv, orgId, n),
      db
        .prepare(
          `INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id)
           VALUES (?, ?, ?, 'x', 1, ?, ?)`,
        )
        .bind(`chunk_${conv}`, conv, orgId, n, `vec_${conv}`),
    ];
    for (let i = 1; i <= n; i++) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence, created_at)
             VALUES (?, ?, ?, 'user', 'x', ?, datetime('now', '-1 hours'))`,
          )
          .bind(`msg_${conv}_${i}`, conv, orgId, i),
      );
    }
    await db.batch(stmts);
    return conv;
  }

  beforeEach(async () => {
    for (const db of [main, shard]) {
      await db.batch([
        db.prepare("DELETE FROM org_databases"),
        db.prepare("DELETE FROM conversation_chunks"),
        db.prepare("DELETE FROM messages"),
        db.prepare("DELETE FROM conversations"),
        db.prepare("DELETE FROM organizations"),
      ]);
    }
    resetAdminMetricsCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * org_main lives in the main database (3 messages). org_moved lives in the
   * shard (5 messages) and still has the copy it was moved from in the main
   * database (5 messages, to be dropped a week later).
   */
  async function movedAndStayed(): Promise<void> {
    await org("org_main");
    await org("org_moved", "SHARD_A");
    await stored(main, "org_main", 3);
    await stored(shard, "org_moved", 5);
    await stored(main, "org_moved", 5); // the old copy
  }

  it("leaves the SQL alone while no shard is bound", async () => {
    const slices = await orgSlices({ DB: main } as unknown as Env);
    expect(slices).toHaveLength(1);
    expect(slices[0].and("organization_id")).toBe("");
    expect(slices[0].where("organization_id")).toBe("");
  });

  it("refuses a figure when the catalog homes an organization in a database this worker does not bind", async () => {
    await org("org_lost", "SHARD_B");
    await expect(orgSlices(makeEnv())).rejects.toBeInstanceOf(OrgDatabaseMissingError);
  });

  it("daily report: counts a moved organization once, from its shard", async () => {
    await movedAndStayed();
    const report = await buildDailyReport(makeEnv());
    expect(report.totals.messages).toBe(8);
    expect(report.totals.conversations).toBe(2);
    expect(report.last_24h.messages_stored).toBe(8);
    expect(report.last_24h.conversations_created).toBe(2);
    expect(report.last_24h.active_orgs).toBe(2);
  });

  it("weekly digest: one per organization, with what its home database holds", async () => {
    await movedAndStayed();
    const posted: Array<{ to: string; saved: number }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { to: string; saved: number };
      posted.push({ to: body.to, saved: body.saved });
      return new Response("{}", { status: 200 });
    });
    expect(await sendWeeklyDigests(makeEnv())).toBe(2);
    expect(posted.sort((a, b) => a.to.localeCompare(b.to))).toEqual([
      { to: "org_main@example.com", saved: 3 },
      { to: "org_moved@example.com", saved: 5 },
    ]);
  });

  it("admin metrics: adds the shard's conversations, messages, chunks and active accounts", async () => {
    await movedAndStayed();
    const slices = await orgSlices(makeEnv());
    const fast = await loadFastMetrics(main, slices);
    expect(fast.conversations).toBe(2);
    expect(fast.messages).toBe(8);
    expect(fast.active_users_30d).toBe(2);
    const slow = await loadSlowMetrics(main, slices);
    expect(slow.chunks).toBe(2);
  });

  function app() {
    const a = new Hono<{ Bindings: Env }>();
    a.route("/admin", mergeOrgs);
    a.route("/admin", admin);
    return a;
  }

  it("admin users: a moved account's counts come from its shard, sorted with everyone else's", async () => {
    await movedAndStayed();
    await org("org_big");
    await stored(main, "org_big", 4);
    const res = await app().request("/admin/users?sort=total_messages&order=desc&limit=2", {}, makeEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      users: Array<{ id: string; conversations: number; total_messages: number }>;
      total: number;
      has_more: boolean;
    };
    expect(body.users.map((u) => [u.id, u.conversations, u.total_messages])).toEqual([
      ["org_moved", 1, 5],
      ["org_big", 1, 4],
    ]);
    expect(body.total).toBe(3);
    expect(body.has_more).toBe(true);
  });

  it("reconciles a moved account's counters from its shard into the main database", async () => {
    await movedAndStayed();
    await reconcileOrgCounters(main, "org_moved", shard);
    const row = await main
      .prepare("SELECT messages_stored_total, conversation_count FROM organizations WHERE id = ?")
      .bind("org_moved")
      .first<{ messages_stored_total: number; conversation_count: number }>();
    expect(row).toEqual({ messages_stored_total: 5, conversation_count: 1 });
    const res = await app().request("/admin/users/org_moved/reconcile-counters", { method: "POST" }, makeEnv());
    expect(await res.json()).toMatchObject({ messages_stored_total: 5, conversation_count: 1 });
  });

  it("refuses to merge two accounts kept in different databases, and moves nothing", async () => {
    await movedAndStayed();
    const res = await app().request(
      "/admin/merge-orgs",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from_email: "org_main@example.com", to_email: "org_moved@example.com" }),
      },
      makeEnv(),
    );
    expect(res.status).toBe(409);
    const left = await main
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE organization_id = 'org_main'")
      .first<{ n: number }>();
    expect(left?.n).toBe(3);
  });

  it("points the operator's one-database tools at a bound shard, and nowhere else", async () => {
    const env = makeEnv();
    expect(databaseNamed(env, undefined)).toBe(main);
    expect(databaseNamed(env, "DB")).toBe(main);
    expect(databaseNamed(env, "SHARD_A")).toBe(shard);
    expect(databaseNamed(env, "SHARD_B")).toBeNull();
    expect(databaseNamed(env, "CHUNKS")).toBeNull();
    const res = await app().request("/admin/db-stats?db=SHARD_Z", {}, env);
    expect(res.status).toBe(400);
  });
});
