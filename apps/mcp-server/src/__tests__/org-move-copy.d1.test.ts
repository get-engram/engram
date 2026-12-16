import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Miniflare } from "miniflare";
import { ftsRowid, orgFtsToken } from "@getengram/db";
import { catchUp, copyPage, type Move } from "../services/org-move.js";
import { applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

describe("org move copy and replay on a shared target (engram#877)", () => {
  let mf: Miniflare;
  let source: D1Database;
  let target: D1Database;
  let move: Move;
  let env: Env;
  const rid = ftsRowid("chk_moving");
  const message = (db: D1Database, org: string, conv: string) =>
    db.prepare(`INSERT INTO messages (id, organization_id, conversation_id, role, content, sequence)
                VALUES ('msg', ?, ?, 'user', ?, 1)`).bind(org, conv, org).run();
  const chunk = (db: D1Database, id: string, org: string) =>
    db.prepare(`INSERT INTO conversation_chunks (id, organization_id, conversation_id, chunk_text, start_sequence,
                 end_sequence, vectorize_id, fts_rowid) VALUES (?, ?, ?, 'lighthouse', 1, 1, ?, ?)`)
      .bind(id, org, org === "moving" ? "conv" : "other", id, rid).run();
  const posting = (word: string) =>
    target.prepare("SELECT rowid FROM chunks_fts_v2 WHERE chunks_fts_v2 MATCH ?").bind(word).first("rowid");
  const pending = () => source.prepare("SELECT COUNT(*) AS n FROM org_move_changes").first("n");

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { SHARD_A: "copy-source", SHARD_B: "copy-target" },
      r2Buckets: { CHUNKS: "copy-chunks" },
    });
    source = await mf.getD1Database("SHARD_A");
    target = await mf.getD1Database("SHARD_B");
    await applyShardMigrations(source);
    await applyShardMigrations(target);
    env = { CHUNKS: await mf.getR2Bucket("CHUNKS") } as unknown as Env;
  }, 60_000);

  afterAll(async () => { await mf?.dispose(); });

  beforeEach(async () => {
    move = { org: "moving", source, target, from: "SHARD_A", to: "SHARD_B", paused: false, since: "" };
    for (const db of [source, target]) {
      await db.batch([
        db.prepare("DELETE FROM org_move_watch"),
        db.prepare("DELETE FROM chunks_fts_v2"),
        db.prepare("DELETE FROM conversation_tags"),
        db.prepare("DELETE FROM conversations"),
        db.prepare("DELETE FROM org_move_changes"),
        db.prepare("INSERT INTO conversations (id, organization_id) VALUES ('conv','moving'), ('other','stays')"),
      ]);
    }
    await source.prepare("INSERT INTO org_move_watch (organization_id) VALUES ('moving')").run();
  });

  it("rolls back the page and keeps the log if an upsert would take another account's id", async () => {
    await source.prepare("UPDATE conversations SET title = 'changed' WHERE id = 'conv'").run();
    await message(source, "moving", "conv");
    await message(target, "stays", "other");
    await expect(copyPage(env, move, "messages", 0)).rejects.toThrow(/conflict/);
    await expect(catchUp(env, move)).rejects.toThrow(/conflict/);
    expect(await target.prepare("SELECT organization_id, content FROM messages").first())
      .toEqual({ organization_id: "stays", content: "stays" });
    expect(await target.prepare("SELECT title FROM conversations WHERE id = 'conv'").first("title")).toBeNull();
    expect(await pending()).toBe(2);
  });

  it("checks parent ownership again inside the write batch, including for tags without a foreign key", async () => {
    await message(source, "moving", "conv");
    await source.prepare("INSERT INTO conversation_tags VALUES ('conv','moving','port')").run();
    const racing = {
      prepare: (sql: string) => target.prepare(sql),
      async batch(stmts: D1PreparedStatement[]) {
        await target.prepare("UPDATE conversations SET organization_id = 'stays' WHERE id = 'conv'").run();
        return target.batch(stmts);
      },
    } as D1Database;
    await expect(copyPage(env, { ...move, target: racing }, "messages", 0)).rejects.toThrow(/conflict/);
    await expect(copyPage(env, move, "conversation_tags", 0)).rejects.toThrow(/parent belongs/);
    await expect(catchUp(env, move)).rejects.toThrow(/parent belongs/);
    expect(await target.prepare("SELECT * FROM messages").first()).toBeNull();
    expect(await pending()).toBe(2);
  });

  it.each(["same id", "same rowid", "orphan"] as const)("preserves an unrelated posting on copy and replay with %s", async (kind) => {
    await chunk(source, "chk_moving", "moving");
    if (kind !== "orphan") await chunk(target, kind === "same id" ? "chk_moving" : "chk_other", "stays");
    await target.prepare("INSERT INTO chunks_fts_v2 (rowid, chunk_text, org) VALUES (?, 'pelican', ?)")
      .bind(rid, orgFtsToken("stays")).run();
    await expect(copyPage(env, move, "conversation_chunks", 0)).rejects.toThrow(/conflict/);
    await expect(catchUp(env, move)).rejects.toThrow(/conflict/);
    expect(await posting("pelican")).toBe(rid);
    expect(await posting("lighthouse")).toBeNull();
    expect(await pending()).toBe(1);
  });

  it("never deletes a shared posting during replay or cascades into someone else's rows", async () => {
    await chunk(source, "chk_moving", "moving");
    await catchUp(env, move);
    await chunk(target, "chk_other", "stays");
    await source.prepare("DELETE FROM conversations WHERE id = 'conv'").run();
    await expect(catchUp(env, move)).rejects.toThrow(/conflict/);
    expect(await posting("lighthouse")).toBe(rid);

    await target.prepare("DELETE FROM conversation_chunks WHERE id = 'chk_other'").run();
    await message(target, "stays", "conv");
    await expect(catchUp(env, move)).rejects.toThrow(/conflict/);
    expect(await target.prepare("SELECT content FROM messages").first("content")).toBe("stays");
    expect(await posting("lighthouse")).toBe(rid);
    expect(await pending()).toBe(2);
    await target.prepare("DELETE FROM messages").run();
    expect((await catchUp(env, move)).done).toBe(true);
    expect(await posting("lighthouse")).toBeNull();
  });

  it("leaves an ignored row's terms alone and retries an unreadable replay once its object is back", async () => {
    await chunk(source, "chk_moving", "moving");
    await copyPage(env, move, "conversation_chunks", 0);
    await source.prepare("UPDATE conversation_chunks SET chunk_text = 'pelican'").run();
    await copyPage(env, move, "conversation_chunks", 0);
    expect(await posting("lighthouse")).toBe(rid);
    expect(await posting("pelican")).toBeNull();
    await source.prepare("UPDATE conversation_chunks SET chunk_text = '', chunk_encoding = 'r2:raw'").run();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await catchUp(env, move)).toMatchObject({ done: false, unindexed: 1, left: 3 });
    } finally {
      log.mockRestore();
    }
    expect(await posting("lighthouse")).toBeNull();
    await env.CHUNKS.put("conv/chk_moving", "pelican");
    expect(await catchUp(env, move)).toMatchObject({ done: true, unindexed: 0 });
    expect(await posting("pelican")).toBe(rid);
  });

  it("checks ownership with indexed lookups, even for the children of a deleted conversation", async () => {
    const guards = new Set<string>();
    const observed = {
      prepare(sql: string) {
        if (sql.includes("ENGRAM_MOVE_CONFLICT")) guards.add(sql);
        return target.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => target.batch(stmts),
    } as D1Database;
    const watched = { ...move, target: observed };
    await chunk(source, "chk_moving", "moving");
    await message(source, "moving", "conv");
    await catchUp(env, watched);
    await source.prepare("DELETE FROM conversations WHERE id = 'conv'").run();
    await catchUp(env, watched);
    const plans: string[] = [];
    for (const sql of guards) {
      const plan = await target.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(sql.match(/\?/g)!.length).fill(null))
        .all<{ detail: string }>();
      plans.push(...plan.results.map((r) => r.detail));
    }
    expect(plans.some((p) => p.includes("idx_chunks_fts_rowid"))).toBe(true);
    expect(plans.filter((p) => p.startsWith("SCAN ") && !/CONSTANT ROW|VIRTUAL TABLE/.test(p))).toEqual([]);
    expect(plans.filter((p) => p.includes("chunks_fts_v2") && !p.includes("="))).toEqual([]);
  });

  it("never treats a missing or incomplete source answer as a delete or an empty change log", async () => {
    await message(source, "moving", "conv");
    await message(target, "moving", "conv");
    for (const table of ["org_move_changes", "messages"]) {
      for (const results of [undefined, [], [{ _total: 1 }]]) {
        const broken = {
          prepare: (sql: string) => sql.includes(`FROM ${table} `)
            ? { bind: () => ({ all: async () => ({ success: true, results }) }) }
            : source.prepare(sql),
        } as D1Database;
        await expect(catchUp(env, { ...move, source: broken })).rejects.toThrow(/incomplete catchup read/);
      }
    }
    expect(await target.prepare("SELECT content FROM messages").first("content")).toBe("moving");
    expect(await pending()).toBe(1);
  });
});
