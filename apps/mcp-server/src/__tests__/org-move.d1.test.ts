import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import { testReader } from "./helpers.js";
import { Miniflare } from "miniflare";
import { clearChunkTexts, ftsRowid, orgFtsToken } from "@getengram/db";
import { admin } from "../routes/admin.js";
import { getConversation } from "../services/conversation.js";
import { CHUNK_R2_ENCODING, chunkObjectKey } from "../services/chunk-store.js";
import { OrgMovingError, sumAcrossOrgs } from "../services/shards.js";
import {
  abortMove,
  catchUp,
  copyPage,
  currentMove,
  dropOldCopy,
  finishMove,
  MOVED_TABLES,
  pauseMove,
  startMove,
  verifyMove,
} from "../services/org-move.js";
import { purgeDeletedOrganizations } from "../cron/purge-deleted.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * engram#394 step 4: moving one organization's data from the main database
 * to a shard, against two real SQLite databases and R2 (Miniflare).
 */
describe("moving an organization to a shard (engram#394), against real SQLite", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;
  let chunks: R2Bucket;
  let env: Env;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "move-main", SHARD_A: "move-shard" },
      r2Buckets: { CHUNKS: "move-chunks", CONTENT: "move-content" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    await applyAllMigrations(main);
    await applyShardMigrations(shard);
    env = {
      DB: main,
      SHARD_A: shard,
      CHUNKS: chunks,
      CONTENT: (await mf.getR2Bucket("CONTENT")) as unknown as R2Bucket,
    } as unknown as Env;
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const db of [main, shard]) {
      await db.batch([
        db.prepare("DELETE FROM chunks_fts_v2"),
        db.prepare("DELETE FROM secrets_vault"),
        db.prepare("DELETE FROM reindex_kept"),
        db.prepare("DELETE FROM message_revisions"),
        db.prepare("DELETE FROM conversation_tags"),
        db.prepare("DELETE FROM conversation_chunks"),
        db.prepare("DELETE FROM messages"),
        db.prepare("DELETE FROM conversations"),
        db.prepare("DELETE FROM org_move_watch"),
        db.prepare("DELETE FROM org_move_changes"),
      ]);
    }
    await main.batch([main.prepare("DELETE FROM org_databases"), main.prepare("DELETE FROM organizations")]);
  });

  const count = async (db: D1Database, table: string, org: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ?`).bind(org).first<{ n: number }>())
      ?.n ?? 0;

  /**
   * An organization with one conversation of `n` messages in the main
   * database: a tag, a revision, a vault entry, and two chunks, one with
   * its text in the row and one whose text is only in R2.
   */
  async function seeded(org: string, n = 3, conv = `conv_${org}`): Promise<string> {
    await main.prepare("INSERT OR IGNORE INTO organizations (id, name) VALUES (?, ?)").bind(org, org).run();
    const chunk = (id: string, text: string, enc: string | null) =>
      main
        .prepare(
          `INSERT INTO conversation_chunks
             (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id, fts_rowid, chunk_encoding)
           VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
        )
        .bind(id, conv, org, text, `vec_${id}`, ftsRowid(id), enc);
    const stmts = [
      main
        .prepare("INSERT INTO conversations (id, organization_id, title, message_count) VALUES (?, ?, 'moved', ?)")
        .bind(conv, org, n),
      main.prepare("INSERT INTO conversation_tags (conversation_id, organization_id, tag) VALUES (?, ?, 'harbour')").bind(conv, org),
      chunk(`chk_${conv}_inline`, "the tide tables at the harbour", null),
      chunk(`chk_${conv}_r2`, "", CHUNK_R2_ENCODING),
      ...[
        [`chk_${conv}_inline`, "the tide tables at the harbour"],
        [`chk_${conv}_r2`, "the ferry timetable for the island"],
      ].map(([id, text]) =>
        main
          .prepare("INSERT INTO chunks_fts_v2 (rowid, chunk_text, org) VALUES (?, ?, ?)")
          .bind(ftsRowid(id), text, orgFtsToken(org)),
      ),
      main
        .prepare(
          `INSERT INTO secrets_vault (id, organization_id, conversation_id, secret_type, encrypted_value, iv)
           VALUES (?, ?, ?, 'api_key', 'enc', 'iv')`,
        )
        .bind(`sec_${conv}`, org, conv),
    ];
    for (let i = 1; i <= n; i++) {
      stmts.push(
        main
          .prepare(
            "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES (?, ?, ?, 'user', ?, ?)",
          )
          .bind(`msg_${conv}_${i}`, conv, org, `message ${i} about the lighthouse`, i),
      );
    }
    stmts.push(
      main
        .prepare(
          `INSERT INTO message_revisions (id, message_id, conversation_id, organization_id, revision, content)
           VALUES (?, ?, ?, ?, 1, 'before the edit')`,
        )
        .bind(`rev_${conv}`, `msg_${conv}_1`, conv, org),
    );
    await main.batch(stmts);
    await chunks.put(chunkObjectKey(conv, `chk_${conv}_r2`), "the ferry timetable for the island");
    return conv;
  }

  /** Copy every table to the end, `limit` rows a page. */
  async function copyAll(org: string, limit = 2): Promise<number> {
    const move = await currentMove(env, org);
    let unindexed = 0;
    for (const table of MOVED_TABLES) {
      let after = 0;
      for (;;) {
        const page = await copyPage(env, move, table, after, limit);
        unindexed += page.unindexed;
        after = page.nextAfter;
        if (page.done) break;
      }
    }
    return unindexed;
  }

  /** Pause, catch up until nothing is left, and finish. */
  async function endMove(org: string, limit?: number) {
    await pauseMove(env, org);
    const move = await currentMove(env, org);
    for (let i = 0; ; i++) {
      const r = await catchUp(env, move, limit);
      if (r.done) break;
      if (i > 50) throw new Error("catchup never finished");
    }
    return finishMove(env, org);
  }

  const keyword = async (db: D1Database, word: string) =>
    (
      await db
        .prepare(
          `SELECT c.id FROM chunks_fts_v2 f JOIN conversation_chunks c ON c.fts_rowid = f.rowid
            WHERE chunks_fts_v2 MATCH ? ORDER BY c.id`,
        )
        .bind(word)
        .all<{ id: string }>()
    ).results?.map((r) => r.id) ?? [];

  it("moves every table, keeps search working, and reads from the shard once finished", async () => {
    const conv = await seeded("org_a", 5);
    await seeded("org_stays", 2);

    await startMove(env, "org_a", "SHARD_A");
    // The copy runs while the organization keeps working.
    expect((await getConversation(env, testReader("org_a"), conv, 50, 0))?.messages).toHaveLength(5);
    expect(await copyAll("org_a")).toBe(0);
    expect(await copyAll("org_a")).toBe(0); // a second pass changes nothing
    await expect(finishMove(env, "org_a")).rejects.toThrow(/pause it/);

    await pauseMove(env, "org_a");
    await expect(getConversation(env, testReader("org_a"), conv, 50, 0)).rejects.toBeInstanceOf(OrgMovingError);
    // Everyone else carries on.
    expect((await getConversation(env, testReader("org_stays"), "conv_org_stays", 50, 0))?.messages).toHaveLength(2);
    const v = await verifyMove(await currentMove(env, "org_a"));
    expect(v.problems).toEqual([]);
    expect(v.tables.messages).toEqual({ source: 5, target: 5 });
    expect(v.tables.conversation_chunks).toEqual({ source: 2, target: 2 });

    const done = await finishMove(env, "org_a");
    expect(done.home).toBe("SHARD_A");
    const read = await getConversation(env, testReader("org_a"), conv, 50, 0);
    expect(read?.messages.map((m) => m.content)).toEqual(
      [1, 2, 3, 4, 5].map((i) => `message ${i} about the lighthouse`),
    );
    // Both chunks findable by keyword in the shard, each once, under the org's token.
    expect(await keyword(shard, "harbour")).toEqual([`chk_${conv}_inline`]);
    expect(await keyword(shard, "ferry")).toEqual([`chk_${conv}_r2`]);
    const tokens = await shard.prepare("SELECT COUNT(*) AS n FROM chunks_fts_v2 WHERE org MATCH ?").bind(orgFtsToken("org_a")).first<{ n: number }>();
    expect(tokens?.n).toBe(2);
    // The source rows are kept, and the figures count the organization once.
    expect(await count(main, "messages", "org_a")).toBe(5);
    const messages = await sumAcrossOrgs(env, (s) => `SELECT COUNT(*) AS n FROM messages ${s.where("organization_id")}`);
    expect(messages).toBe(7);
  });

  it("catches up what changed while the copy ran: new, edited and deleted rows, tags, chunks", async () => {
    const conv = await seeded("org_live", 4);
    await seeded("org_other", 1);
    await startMove(env, "org_live", "SHARD_A");
    await copyAll("org_live");

    // The organization keeps working while the copy runs.
    const fresh = "conv_fresh";
    await main.batch([
      main.prepare("UPDATE messages SET content = 'edited while moving' WHERE id = ?").bind(`msg_${conv}_2`),
      main.prepare("DELETE FROM messages WHERE id = ?").bind(`msg_${conv}_4`),
      main.prepare("UPDATE conversations SET title = 'renamed', message_count = 3 WHERE id = ?").bind(conv),
      main.prepare("DELETE FROM conversation_tags WHERE conversation_id = ?").bind(conv),
      main
        .prepare("INSERT INTO conversation_tags (conversation_id, organization_id, tag) VALUES (?, 'org_live', 'tide')")
        .bind(conv),
      main.prepare("DELETE FROM chunks_fts_v2 WHERE rowid = ?").bind(ftsRowid(`chk_${conv}_inline`)),
      main.prepare("DELETE FROM conversation_chunks WHERE id = ?").bind(`chk_${conv}_inline`),
      main
        .prepare("INSERT INTO conversations (id, organization_id, title, message_count) VALUES (?, 'org_live', 'new', 1)")
        .bind(fresh),
      main
        .prepare(
          "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES ('msg_fresh', ?, 'org_live', 'user', 'written mid-move', 1)",
        )
        .bind(fresh),
      main
        .prepare(
          `INSERT INTO conversation_chunks
             (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id, fts_rowid)
           VALUES ('chk_fresh', ?, 'org_live', 'a pelican on the breakwater', 1, 1, 'vec_chk_fresh', ?)`,
        )
        .bind(fresh, ftsRowid("chk_fresh")),
      // Another organization's writes are not recorded.
      main.prepare("UPDATE messages SET content = 'not watched' WHERE organization_id = 'org_other'"),
    ]);
    expect(
      (await main.prepare("SELECT COUNT(*) AS n FROM org_move_changes WHERE organization_id <> 'org_live'").first<{ n: number }>())?.n,
    ).toBe(0);

    // A message copied before its conversation existed in the target waits for catchup.
    const page = await copyPage(env, await currentMove(env, "org_live"), "messages", 0, 50);
    expect(page.waiting).toBe(1);

    const before = await verifyMove(await currentMove(env, "org_live"));
    expect(before.ok).toBe(false);
    expect(before.pending).toBeGreaterThan(0);

    // Catching up while still online, a few changes at a time, then the rest once paused.
    const move = await currentMove(env, "org_live");
    expect((await catchUp(env, move, 3)).replayed).toBe(3);
    await main.prepare("UPDATE messages SET content = 'edited again' WHERE id = ?").bind(`msg_${conv}_3`).run();
    const done = await endMove("org_live", 4);
    expect(done.problems).toEqual([]);
    expect(done.home).toBe("SHARD_A");

    for (const table of MOVED_TABLES) {
      const cols = (await shard.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all<{ name: string }>())
        .results!.map((r) => r.name)
        .join(", ");
      const rows = async (db: D1Database) =>
        (await db.prepare(`SELECT ${cols} FROM ${table} WHERE organization_id = 'org_live' ORDER BY 1, 2`).all()).results;
      expect(await rows(shard), table).toEqual(await rows(main));
    }
    expect(await keyword(shard, "pelican")).toEqual(["chk_fresh"]);
    expect(await keyword(shard, "harbour")).toEqual([]);
    expect(await keyword(shard, "ferry")).toEqual([`chk_${conv}_r2`]);
    // Nothing is recorded any more.
    for (const t of ["org_move_watch", "org_move_changes"]) {
      expect((await main.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n).toBe(0);
    }
    await main.prepare("UPDATE messages SET content = 'after the move' WHERE id = 'msg_fresh'").run();
    expect((await main.prepare("SELECT COUNT(*) AS n FROM org_move_changes").first<{ n: number }>())?.n).toBe(0);
  });

  it("a chunk cleared to R2 while the organization is watched still reports cleared", async () => {
    // D1 counts the change the trigger records in the UPDATE's figure.
    const conv = await seeded("org_clear", 1);
    await main.prepare("UPDATE conversation_chunks SET created_at = datetime('now', '-1 hour')").run();
    await startMove(env, "org_clear", "SHARD_A");
    const cleared = await clearChunkTexts(main, [{ id: `chk_${conv}_inline`, text: "the tide tables at the harbour" }], {
      encoding: CHUNK_R2_ENCODING,
      settleSeconds: 60,
    });
    expect(cleared).toEqual([true]);
    expect((await main.prepare("SELECT COUNT(*) AS n FROM org_move_changes").first<{ n: number }>())?.n).toBe(1);
  });

  it("will not finish while recorded changes are not caught up", async () => {
    await seeded("org_late", 2);
    await startMove(env, "org_late", "SHARD_A");
    await copyAll("org_late");
    await pauseMove(env, "org_late");
    // A write that was already under way when the pause came lands late.
    await main
      .prepare(
        "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES ('msg_late', 'conv_org_late', 'org_late', 'user', 'late', 3)",
      )
      .run();
    await expect(finishMove(env, "org_late")).rejects.toThrow(/messages: 3 in DB, 2 in SHARD_A.*not caught up/);
    expect((await currentMove(env, "org_late")).to).toBe("SHARD_A");
    expect((await endMove("org_late")).home).toBe("SHARD_A");
  });

  it("leaves a chunk whose text cannot be read out of the index, and will not finish until it is in", async () => {
    const conv = await seeded("org_gap", 1);
    await chunks.delete(chunkObjectKey(conv, `chk_${conv}_r2`));
    await startMove(env, "org_gap", "SHARD_A");
    expect(await copyAll("org_gap")).toBe(1);
    const v = await verifyMove(await currentMove(env, "org_gap"));
    expect(v.ok).toBe(false);
    expect(v.unindexed).toBe(1);
    await pauseMove(env, "org_gap");
    await expect(finishMove(env, "org_gap")).rejects.toThrow(/keyword index/);
  });

  it("abort drops what was copied and lets the organization back in where it was", async () => {
    const conv = await seeded("org_back", 2);
    await startMove(env, "org_back", "SHARD_A");
    await copyAll("org_back");
    await pauseMove(env, "org_back");
    await main.prepare("UPDATE messages SET content = 'x' WHERE organization_id = 'org_back'").run();
    const r = await abortMove(env, "org_back");
    for (const t of ["org_move_watch", "org_move_changes"]) {
      expect((await main.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n).toBe(0);
    }
    expect(r.home).toBe("DB");
    expect(r.dropped).toBeGreaterThan(0);
    for (const table of MOVED_TABLES) expect(await count(shard, table, "org_back")).toBe(0);
    expect(await keyword(shard, "harbour")).toEqual([]);
    expect((await getConversation(env, testReader("org_back"), conv, 50, 0))?.messages).toHaveLength(2);
    // And it can be moved again from scratch.
    await startMove(env, "org_back", "SHARD_A");
    await copyAll("org_back");
    expect((await endMove("org_back")).home).toBe("SHARD_A");
  });

  it("refuses a move that cannot be right", async () => {
    await seeded("org_r", 1);
    await expect(startMove(env, "org_r", "SHARD_B")).rejects.toThrow(/not bound/);
    await expect(startMove(env, "org_r", "DB")).rejects.toThrow(/already in DB/);
    await expect(startMove(env, "org_none", "SHARD_A")).rejects.toThrow(/no organization/);
    await main.prepare("UPDATE organizations SET deleted_at = datetime('now') WHERE id = 'org_r'").run();
    await expect(startMove(env, "org_r", "SHARD_A")).rejects.toThrow(/deleted/);

    await seeded("org_left", 1);
    await shard
      .prepare("INSERT INTO conversations (id, organization_id) VALUES ('conv_old_copy', 'org_left')")
      .run();
    await expect(startMove(env, "org_left", "SHARD_A")).rejects.toThrow(/already holds conversations/);
    expect(await main.prepare("SELECT COUNT(*) AS n FROM org_databases").first<{ n: number }>()).toEqual({ n: 0 });

    await expect(finishMove(env, "org_left")).rejects.toThrow(/not being moved/);
    await expect(abortMove(env, "org_left")).rejects.toThrow(/not being moved/);
  });

  it("drops the old copy a week after the move, a page at a time, and nothing else", async () => {
    const conv = await seeded("org_old", 4);
    await seeded("org_stays", 2);
    await startMove(env, "org_old", "SHARD_A");
    await copyAll("org_old");
    await endMove("org_old");

    // Until the copy is gone, the organization cannot move again.
    await expect(startMove(env, "org_old", "DB")).rejects.toThrow(/drop it first/);
    await expect(dropOldCopy(env, "org_old")).rejects.toThrow(/stays until/);
    const sixDays = new Date(Date.now() + 6 * 86_400_000);
    await expect(dropOldCopy(env, "org_old", sixDays)).rejects.toThrow(/stays until/);

    const later = new Date(Date.now() + 8 * 86_400_000);
    let calls = 0;
    for (;;) {
      calls++;
      const page = await dropOldCopy(env, "org_old", later, 2);
      if (page.done) break;
      // D1 counts the keyword index's own writes in a chunk page's figure.
      expect(page.deleted).toBeGreaterThan(0);
    }
    expect(calls).toBeGreaterThan(MOVED_TABLES.length);
    for (const table of MOVED_TABLES) expect(await count(main, table, "org_old")).toBe(0);
    // The main database's keyword index holds the organization that stayed, and only it.
    expect(await keyword(main, "harbour")).toEqual(["chk_conv_org_stays_inline"]);
    expect(
      (await main.prepare("SELECT COUNT(*) AS n FROM chunks_fts_v2").first<{ n: number }>())?.n,
    ).toBe(2);
    // The shard copy, and the organization that stayed, are untouched.
    expect((await getConversation(env, testReader("org_old"), conv, 50, 0))?.messages).toHaveLength(4);
    expect((await getConversation(env, testReader("org_stays"), "conv_org_stays", 50, 0))?.messages).toHaveLength(2);
    await expect(dropOldCopy(env, "org_old", later)).rejects.toThrow(/no old copy/);
    await expect(dropOldCopy(env, "org_stays", later)).rejects.toThrow(/no old copy/);
  });

  it("erasing a deleted account takes the old copy too, without waiting out the week", async () => {
    await seeded("org_gone", 3);
    await startMove(env, "org_gone", "SHARD_A");
    await copyAll("org_gone");
    await endMove("org_gone");
    await main.prepare("UPDATE organizations SET deleted_at = datetime('now', '-31 days') WHERE id = 'org_gone'").run();
    const vectors: string[] = [];
    const purgeEnv = {
      ...env,
      VECTORIZE: { async deleteByIds(ids: string[]) { vectors.push(...ids); return { mutationId: "m" }; } },
    } as unknown as Env;
    const failures: Array<{ id: string; error: string }> = [];
    expect(await purgeDeletedOrganizations(purgeEnv, failures)).toBe(1);
    expect(failures).toEqual([]);
    for (const table of MOVED_TABLES) {
      expect(await count(main, table, "org_gone")).toBe(0);
      expect(await count(shard, table, "org_gone")).toBe(0);
    }
    for (const db of [main, shard]) {
      expect((await db.prepare("SELECT COUNT(*) AS n FROM chunks_fts_v2").first<{ n: number }>())?.n).toBe(0);
    }
    expect(await main.prepare("SELECT COUNT(*) AS n FROM org_databases").first<{ n: number }>()).toEqual({ n: 0 });
    expect(vectors.sort()).toEqual(["vec_chk_conv_org_gone_inline", "vec_chk_conv_org_gone_r2"]);
  });

  it("the admin routes take the steps in order and say what is wrong", async () => {
    await seeded("org_http", 1);
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);
    const post = (path: string, body: unknown) =>
      app.request(`/admin/org-move/${path}`, { method: "POST", body: JSON.stringify(body) }, env);

    expect((await post("copy", { org: "org_http", table: "messages" })).status).toBe(409);
    const started = await post("start", { org: "org_http", to: "SHARD_A" });
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ from: "DB", to: "SHARD_A", state: "live" });
    expect((await post("copy", { org: "org_http", table: "messages", limit: 201 })).status).toBe(400);
    expect((await post("copy", { org: "org_http", table: "organizations" })).status).toBe(400);
    expect((await post("copy", { org: "org_http", table: "messages", after: -1 })).status).toBe(400);
    for (const table of MOVED_TABLES) {
      const page = await post("copy", { org: "org_http", table });
      expect(page.status).toBe(200);
    }
    expect(await (await post("catchup", { org: "org_http" })).json()).toMatchObject({ done: true, left: 0 });
    expect((await post("finish", { org: "org_http" })).status).toBe(409);
    expect(await (await post("pause", { org: "org_http" })).json()).toMatchObject({ state: "moving" });
    const v = await app.request("/admin/org-move/verify?org=org_http", {}, env);
    expect(await v.json()).toMatchObject({ ok: true });
    const fin = await post("finish", { org: "org_http" });
    expect(await fin.json()).toMatchObject({ ok: true, home: "SHARD_A" });
    expect((await post("start", { to: "SHARD_A" })).status).toBe(400);
  });
});
