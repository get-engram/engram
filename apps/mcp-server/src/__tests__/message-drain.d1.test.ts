import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { admin } from "../routes/admin.js";
import { drainBatch } from "../services/drain-batch.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * Moving message bodies that are still in D1 to R2, with a shard bound
 * (engram#394), against real SQLite and R2. content/<message id> is one
 * object for both copies of a moved account, so walking the copy it left
 * behind must not write there.
 */
describe("draining inline message bodies with a shard bound, against real SQLite and R2", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;
  let content: R2Bucket;
  let env: Env;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "drain-main", SHARD_A: "drain-shard" },
      r2Buckets: { CONTENT: "drain-content" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    content = (await mf.getR2Bucket("CONTENT")) as unknown as R2Bucket;
    await applyAllMigrations(main);
    await applyShardMigrations(shard);
    await main.prepare("INSERT INTO organizations (id, name) VALUES ('org_main', 'm'), ('org_moved', 'x')").run();
    env = { DB: main, SHARD_A: shard, CONTENT: content } as unknown as Env;
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    for (const db of [main, shard]) {
      await db.batch([db.prepare("DELETE FROM messages"), db.prepare("DELETE FROM conversations")]);
    }
    await main.prepare("DELETE FROM org_databases").run();
    for (const o of (await content.list()).objects) await content.delete(o.key);
  });

  async function message(db: D1Database, org: string, id: string, body: string, encoding: string | null = null) {
    await db.prepare("INSERT OR IGNORE INTO conversations (id, organization_id) VALUES (?, ?)").bind(`conv_${org}`, org).run();
    await db
      .prepare(
        "INSERT INTO messages (id, conversation_id, organization_id, role, content, content_encoding, sequence) VALUES (?, ?, ?, 'user', ?, ?, (SELECT COUNT(*) + 1 FROM messages))",
      )
      .bind(id, `conv_${org}`, org, body, encoding)
      .run();
  }
  const row = (db: D1Database, id: string) =>
    db.prepare("SELECT content, content_encoding FROM messages WHERE id = ?").bind(id).first<{ content: string; content_encoding: string | null }>();
  const body = async (id: string) => (await (await content.get(`content/${id}`))?.text()) ?? null;

  it("leaves the copy a move left behind alone, so an edit or a delete made since is not undone", async () => {
    await message(main, "org_main", "msg_main", "still here");
    // Both were inline when the account moved. One was edited since, so its
    // body is in R2, and one was deleted.
    await message(main, "org_moved", "msg_edited", "first wording");
    await message(main, "org_moved", "msg_deleted", "deleted since");
    await message(shard, "org_moved", "msg_edited", "", "r2:raw");
    await content.put("content/msg_edited", "second wording");
    await main.prepare("INSERT INTO org_databases (organization_id, binding, state, moved_from) VALUES ('org_moved', 'SHARD_A', 'live', 'DB')").run();

    expect(await drainBatch(env, 0, 10)).toMatchObject({ processed: 3, elsewhere: 2, swapped: 1, putFailed: 0, done: false });
    expect(await body("msg_edited")).toBe("second wording");
    expect(await body("msg_deleted")).toBeNull();
    expect(await row(main, "msg_edited")).toEqual({ content: "first wording", content_encoding: null });
    expect(await body("msg_main")).toBe("still here");
    expect(await row(main, "msg_main")).toEqual({ content: "", content_encoding: "r2:raw" });
  });

  it("walks the shard it is given, by the admin route, and says what it stepped over", async () => {
    await message(shard, "org_moved", "msg_here", "kept inline");
    await message(shard, "org_main", "msg_stray", "what an abandoned move left");
    await main.prepare("INSERT INTO org_databases (organization_id, binding, state) VALUES ('org_moved', 'SHARD_A', 'live')").run();
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);
    const call = async (query: string) => {
      const res = await app.request(`/admin/backfill-content-to-r2?${query}`, { method: "POST" }, env);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const first = await call("db=SHARD_A&batch=10");
    expect(first.body).toEqual({
      batch: 10,
      after: 0,
      processed: 2,
      elsewhere: 1,
      verified_and_swapped: 1,
      put_failed: 0,
      next_after: expect.any(Number),
      done: false,
    });
    expect(await body("msg_here")).toBe("kept inline");
    expect(await body("msg_stray")).toBeNull();
    expect((await call(`db=SHARD_A&after=${first.body.next_after}`)).body).toMatchObject({ processed: 0, done: true });
    expect((await call("db=SHARD_B")).status).toBe(400);
  });

  it("resumes an identical copy but never overwrites an edit's new object before its D1 update", async () => {
    await message(main, "org_main", "msg_retry", "unchanged");
    await message(main, "org_main", "msg_edit", "original");
    await content.put("content/msg_retry", "unchanged");
    await content.put("content/msg_edit", "updated");
    expect(await drainBatch(env, 0, 10)).toMatchObject({ processed: 2, swapped: 1, putFailed: 1 });
    expect(await row(main, "msg_retry")).toEqual({ content: "", content_encoding: "r2:raw" });
    expect(await row(main, "msg_edit")).toEqual({ content: "original", content_encoding: null });
    expect(await body("msg_edit")).toBe("updated");
  });

  it("preserves concurrent edits and removes the copy of a concurrently deleted row", async () => {
    await message(main, "org_main", "msg_edit", "original");
    await message(main, "org_main", "msg_remove", "removed");
    const racing = new Proxy(main, {
      get(target, key) {
        if (key !== "batch") return (Reflect.get(target, key) as () => unknown).bind(target);
        return async (statements: D1PreparedStatement[]) => {
          await target.prepare("UPDATE messages SET content = 'updated' WHERE id = 'msg_edit'").run();
          await target.prepare("DELETE FROM messages WHERE id = 'msg_remove'").run();
          return target.batch(statements);
        };
      },
    });
    expect(await drainBatch({ ...env, DB: racing }, 0, 10)).toMatchObject({ processed: 2, swapped: 0 });
    expect(await row(main, "msg_edit")).toEqual({ content: "updated", content_encoding: null });
    expect(await body("msg_remove")).toBeNull();
  });

  it("keeps a row whose object could not be written", async () => {
    await message(main, "org_main", "msg_a", "a");
    await message(main, "org_main", "msg_b", "b");
    const failing = new Proxy(content, {
      get(target, key) {
        if (key !== "put") return (Reflect.get(target, key) as () => unknown).bind(target);
        return async (k: string, v: string) => {
          if (k === "content/msg_a") throw new Error("R2 down (test)");
          return target.put(k, v);
        };
      },
    });
    expect(await drainBatch({ ...env, CONTENT: failing } as Env, 0, 10)).toMatchObject({ processed: 2, swapped: 1, putFailed: 1 });
    expect(await row(main, "msg_a")).toEqual({ content: "a", content_encoding: null });
    expect(await row(main, "msg_b")).toEqual({ content: "", content_encoding: "r2:raw" });
  });
});
