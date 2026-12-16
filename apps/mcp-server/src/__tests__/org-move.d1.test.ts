import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import { testReader } from "./helpers.js";
import { Miniflare } from "miniflare";
import { clearChunkTexts, ftsRowid, orgFtsToken } from "@getengram/db";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerDeleteConversation } from "../mcp/tools/delete-conversation.js";
import { admin } from "../routes/admin.js";
import { v1 } from "../routes/v1.js";
import { withOrgWriter } from "../services/move-writers.js";
import { getConversation, deleteConversation } from "../services/conversation.js";
import { CHUNK_R2_ENCODING, chunkObjectKey } from "../services/chunk-store.js";
import { OrgMovingError, sumAcrossOrgs } from "../services/shards.js";
import {
  abortMove,
  catchUp,
  copyPage,
  currentMove,
  dropOldCopy,
  finishMove,
  PAUSE_SETTLE_SECONDS,
  MOVED_TABLES,
  type MovedTable,
  PARENT,
  pauseMove,
  resumeMove,
  startMove,
  verifyMove,
  withMoveCommand,
} from "../services/org-move.js";
import { encodeContent } from "../utils/compress.js";
import { purgeDeletedOrganizations } from "../cron/purge-deleted.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { AuthContext, Env } from "../types.js";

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
  /** What the chunk walkers (ChunkMoverDO) were told, and what they answer. */
  let told: string[] = [];
  let walkerAnswer = () => Response.json({ dailyFrom: null });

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
      CHUNK_MOVER: {
        idFromName: (name: string) => name,
        get: (name: string) => ({
          fetch: async (url: string, init?: RequestInit) => {
            told.push(`${init?.method} ${name} ${url}`);
            return walkerAnswer();
          },
        }),
      },
    } as unknown as Env;
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    told = [];
    walkerAnswer = () => Response.json({ dailyFrom: null });
    for (const db of [main, shard]) {
      await db.batch([
        db.prepare("DELETE FROM org_move_watch"),
        db.prepare("DELETE FROM chunks_fts_v2"),
        db.prepare("DELETE FROM secrets_vault"),
        db.prepare("DELETE FROM reindex_kept"),
        db.prepare("DELETE FROM message_revisions"),
        db.prepare("DELETE FROM conversation_tags"),
        db.prepare("DELETE FROM conversation_chunks"),
        db.prepare("DELETE FROM messages"),
        db.prepare("DELETE FROM conversations"),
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
      main
        .prepare(
          `INSERT INTO reindex_kept (id, organization_id, conversation_id, trigger, message_id, sequence, role, unreadable, kept_chunks)
           VALUES (?, ?, ?, 'edit', ?, 1, 'user', '[]', '[]')`,
        )
        .bind(`kept_${conv}`, org, conv, `msg_${conv}_1`),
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

  /** Finish refuses in the first minute of a pause; most tests are about something else. */
  const aMinuteOn = () => new Date(Date.now() + PAUSE_SETTLE_SECONDS * 1000 + 1000);

  /** Pause, catch up until nothing is left, and finish. */
  async function endMove(org: string, limit?: number) {
    await pauseMove(env, org);
    const move = await currentMove(env, org);
    for (let i = 0; ; i++) {
      const r = await catchUp(env, move, limit);
      if (r.done) break;
      if (i > 50) throw new Error("catchup never finished");
    }
    return finishMove(env, org, aMinuteOn());
  }

  const catalogRow = (org: string) =>
    main.prepare("SELECT binding, state, moving_to, moved_from FROM org_databases WHERE organization_id = ?").bind(org).first();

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

    const done = await finishMove(env, "org_a", aMinuteOn());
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
    // Stale database handles must not accept updates after cutover.
    await expect(main.prepare("UPDATE messages SET content = 'after the move' WHERE id = 'msg_fresh'").run())
      .rejects.toThrow(/ENGRAM_MOVE_SEALED/);
    expect(await count(main, "org_move_changes", "org_live")).toBe(0);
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
    await expect(finishMove(env, "org_late", aMinuteOn())).rejects.toThrow(/messages: 3 in DB, 2 in SHARD_A.*not caught up/);
    expect((await currentMove(env, "org_late")).to).toBe("SHARD_A");
    expect((await endMove("org_late")).home).toBe("SHARD_A");
  });

  it("will not finish in the first minute of the pause, when a save from before it can still land", async () => {
    await seeded("org_wait", 2);
    await startMove(env, "org_wait", "SHARD_A");
    await copyAll("org_wait");
    // The minute counts from the pause, not from the start of the move.
    await main.prepare("UPDATE org_databases SET updated_at = datetime('now', '-1 hour') WHERE organization_id = 'org_wait'").run();
    const paused = await pauseMove(env, "org_wait");
    const at = (seconds: number) => new Date(Date.parse(`${paused.since.replace(" ", "T")}Z`) + seconds * 1000);
    expect(Math.abs(at(0).getTime() - Date.now())).toBeLessThan(10_000);

    // Nothing is left to catch up and the copies match: only the clock says no.
    expect((await verifyMove(paused)).ok).toBe(true);
    await expect(finishMove(env, "org_wait", at(0))).rejects.toThrow(/finish in 60 seconds/);
    await expect(finishMove(env, "org_wait", at(59.5))).rejects.toThrow(/finish in 1 seconds/);
    // Pausing again does not start the minute over.
    expect((await pauseMove(env, "org_wait")).since).toBe(paused.since);

    // The save lands. Finish sees it and the next catchup brings it.
    await main
      .prepare(
        "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES ('msg_under_way', 'conv_org_wait', 'org_wait', 'user', 'late', 3)",
      )
      .run();
    await expect(finishMove(env, "org_wait", at(60))).rejects.toThrow(/not caught up/);
    await catchUp(env, await currentMove(env, "org_wait"));
    expect((await finishMove(env, "org_wait", at(60))).home).toBe("SHARD_A");
    expect(await count(shard, "messages", "org_wait")).toBe(3);
  });

  it("tells the target's chunk walker where the account's rows begin, and does not switch if it cannot", async () => {
    // Another account's rows come first in the shard.
    await shard.batch([
      shard.prepare("INSERT INTO conversations (id, organization_id) VALUES ('conv_first', 'org_first')"),
      ...[1, 2, 3].map((i) =>
        shard
          .prepare(
            "INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id) VALUES (?, 'conv_first', 'org_first', 't', 1, 1, ?)",
          )
          .bind(`chk_first_${i}`, `vec_first_${i}`),
      ),
    ]);
    await seeded("org_told", 2);
    await startMove(env, "org_told", "SHARD_A");
    await copyAll("org_told");
    await pauseMove(env, "org_told");
    expect(told).toEqual([]);

    walkerAnswer = () => new Response("no", { status: 500 });
    await expect(finishMove(env, "org_told", aMinuteOn())).rejects.toThrow(/walker of SHARD_A answered 500/);
    expect((await currentMove(env, "org_told")).paused).toBe(true);

    walkerAnswer = () => Response.json({ dailyFrom: 3 });
    expect((await finishMove(env, "org_told", aMinuteOn())).home).toBe("SHARD_A");
    const first = await shard
      .prepare("SELECT MIN(rowid) AS r FROM conversation_chunks WHERE organization_id = 'org_told'")
      .first<{ r: number }>();
    expect(first!.r).toBeGreaterThan(3);
    const call = `POST chunk-mover:SHARD_A https://do/arrived?db=SHARD_A&from=${first!.r}`;
    expect(told).toEqual([call, call]);
    // One step into an index, however many rows the account has.
    const plan = await shard
      .prepare(
        "EXPLAIN QUERY PLAN SELECT rowid AS rid FROM conversation_chunks INDEXED BY idx_chunks_org WHERE organization_id = ? ORDER BY rowid LIMIT 1",
      )
      .bind("org_told")
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail)).toEqual([
      "SEARCH conversation_chunks USING COVERING INDEX idx_chunks_org (organization_id=?)",
    ]);

    // An account with nothing to clear has nothing to say.
    told = [];
    await main.prepare("INSERT INTO organizations (id, name) VALUES ('org_quiet', 'q')").run();
    await startMove(env, "org_quiet", "SHARD_A");
    expect((await endMove("org_quiet")).home).toBe("SHARD_A");
    expect(told).toEqual([]);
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
    await expect(finishMove(env, "org_gap", aMinuteOn())).rejects.toThrow(/keyword index/);
  });

  it("abort lets the organization back in before it deletes anything, and a drop takes the rest", async () => {
    const conv = await seeded("org_large", 3);
    await startMove(env, "org_large", "SHARD_A");
    await copyAll("org_large", 50);
    await pauseMove(env, "org_large");
    const reads = async () => (await getConversation(env, testReader("org_large"), conv, 50, 0))?.messages.length;
    await expect(reads()).rejects.toThrow(OrgMovingError);

    // The target fails every delete: the account is back all the same.
    const stuck = new Proxy(shard, {
      get(target, key) {
        if (key === "batch") return () => Promise.reject(new Error("D1 DB is overloaded"));
        return (Reflect.get(target, key) as () => unknown).bind(target);
      },
    });
    await expect(abortMove({ ...env, SHARD_A: stuck } as Env, "org_large")).rejects.toThrow("overloaded");
    expect(await reads()).toBe(3);
    expect(await catalogRow("org_large")).toMatchObject({ binding: "DB", state: "live", moving_to: null, moved_from: "SHARD_A" });
    expect(await main.prepare("SELECT 1 AS x FROM org_move_watch").first()).toBeNull();

    // What is left is in the way of a new move, and goes without a week's wait.
    await expect(startMove(env, "org_large", "SHARD_A")).rejects.toThrow(/copy left in SHARD_A .* drop it first/);
    let calls = 0;
    while (!(await dropOldCopy(env, "org_large")).done) calls++;
    expect(calls).toBeGreaterThan(3);
    for (const t of MOVED_TABLES) {
      expect(await count(shard, t, "org_large"), t).toBe(0);
      expect(await count(main, t, "org_large"), t).toBeGreaterThan(t === "reindex_kept" ? -1 : 0);
    }
    expect(await keyword(shard, "harbour")).toEqual([]);

    // One call deletes only so much.
    await startMove(env, "org_large", "SHARD_A");
    await copyAll("org_large", 50);
    const first = await abortMove(env, "org_large", 2);
    expect(first).toMatchObject({ home: "DB", done: false, next: "drop until done" });
    expect(first.dropped).toBeGreaterThan(0);
    expect(await count(shard, "messages", "org_large")).toBe(3);
    while (!(await dropOldCopy(env, "org_large")).done);
    expect(await catalogRow("org_large")).toMatchObject({ binding: "DB", state: "live", moved_from: null });
  });

  it("abort drops what was copied and lets the organization back in where it was", async () => {
    const conv = await seeded("org_back", 2);
    await startMove(env, "org_back", "SHARD_A");
    await copyAll("org_back");
    await pauseMove(env, "org_back");
    await main.prepare("UPDATE messages SET content = 'x' WHERE organization_id = 'org_back'").run();
    const r = await abortMove(env, "org_back");
    expect(r.done).toBe(true);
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
    await expect(dropOldCopy(env, "org_old", { now: sixDays })).rejects.toThrow(/stays until/);

    const later = new Date(Date.now() + 8 * 86_400_000);
    let calls = 0;
    for (;;) {
      calls++;
      const page = await dropOldCopy(env, "org_old", { now: later, limit: 2 });
      if (page.done) break;
      // D1 counts the keyword index's own writes in a chunk page's figure.
      expect(page.deleted).toBeGreaterThan(0);
    }
    expect(calls).toBeGreaterThan(MOVED_TABLES.length);
    for (const table of MOVED_TABLES) expect(await count(main, table, "org_old")).toBe(0);
    // Nothing is watched any more, and the drop's own deletes were not recorded.
    for (const t of ["org_move_watch", "org_move_changes"]) {
      expect((await main.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n).toBe(0);
    }
    // The main database's keyword index holds the organization that stayed, and only it.
    expect(await keyword(main, "harbour")).toEqual(["chk_conv_org_stays_inline"]);
    expect(
      (await main.prepare("SELECT COUNT(*) AS n FROM chunks_fts_v2").first<{ n: number }>())?.n,
    ).toBe(2);
    // The shard copy, and the organization that stayed, are untouched.
    expect((await getConversation(env, testReader("org_old"), conv, 50, 0))?.messages).toHaveLength(4);
    expect((await getConversation(env, testReader("org_stays"), "conv_org_stays", 50, 0))?.messages).toHaveLength(2);
    await expect(dropOldCopy(env, "org_old", { now: later })).rejects.toThrow(/no old copy/);
    await expect(dropOldCopy(env, "org_stays", { now: later })).rejects.toThrow(/no old copy/);
  });

  /** Simulate an old copy from before the database write fence was installed. */
  const landLate = async (org: string, id: string, sequence: number) => {
    await main.prepare("UPDATE org_move_watch SET sealed=0 WHERE organization_id=?").bind(org).run();
    return main
      .prepare(
        "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES (?, ?, ?, 'user', 'late', ?)",
      )
      .bind(id, `conv_${org}`, org, sequence)
      .run();
  };

  it("will not drop an old copy that something was written to after the switch", async () => {
    await seeded("org_tail", 3);
    await startMove(env, "org_tail", "SHARD_A");
    await copyAll("org_tail");
    expect((await endMove("org_tail")).late).toBe(0);
    await landLate("org_tail", "msg_tail_1", 4);
    await landLate("org_tail", "msg_tail_2", 5);
    const all = Object.fromEntries(await Promise.all(MOVED_TABLES.map(async (t) => [t, await count(main, t, "org_tail")])));

    const later = new Date(Date.now() + 8 * 86_400_000);
    const seqs = (await main.prepare("SELECT seq FROM org_move_changes ORDER BY seq").all<{ seq: number }>()).results.map((r) => r.seq);
    expect(seqs).toHaveLength(2);
    await expect(dropOldCopy(env, "org_tail", { now: later })).rejects.toThrow(
      `SHARD_A may not have it. Compare these, then pass seen: ${seqs[1]}. messages msg_tail_1, messages msg_tail_2`,
    );
    // Having looked at the first says nothing about the second.
    await expect(dropOldCopy(env, "org_tail", { now: later, seen: seqs[0] })).rejects.toThrow(/pass seen: \d+\. messages msg_tail_2$/);
    for (const t of MOVED_TABLES) expect(await count(main, t, "org_tail")).toBe(all[t]);

    // Looked at: it goes on, and the calls that follow need not say so again.
    expect((await dropOldCopy(env, "org_tail", { now: later, limit: 1, seen: seqs[1] })).deleted).toBe(1);
    // One of the two was brought over by hand. The other is in the old copy
    // only, so having seen it was not enough.
    await shard
      .prepare(
        "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES ('msg_tail_1', 'conv_org_tail', 'org_tail', 'user', 'late', 4)",
      )
      .run();
    const dropAll = async (...gone: string[]) => {
      while (!(await dropOldCopy(env, "org_tail", { now: later, gone })).done);
    };
    for (const gone of [[], ["msg_tail_1", "msg_tail"]]) {
      await expect(dropAll(...gone)).rejects.toThrow(/1 of these 5 messages rows are not in SHARD_A .* in gone: msg_tail_2$/);
    }
    expect(await count(main, "messages", "org_tail")).toBe(5);
    await dropAll("msg_tail_2");
    for (const t of MOVED_TABLES) expect(await count(main, t, "org_tail")).toBe(0);
    expect(await count(shard, "messages", "org_tail")).toBe(4);
  });

  describe("the drop looks at the live copy first", () => {
    const later = new Date(Date.now() + 8 * 86_400_000);
    const dropAll = async (org: string) => {
      while (!(await dropOldCopy(env, org, { now: later })).done);
    };
    const moved = async (org: string, n: number, before?: (conv: string) => Promise<unknown>) => {
      const conv = await seeded(org, n);
      await before?.(conv);
      await startMove(env, org, "SHARD_A");
      await copyAll(org, 50);
      await endMove(org);
      return conv;
    };
    const logged = (org: string, action: string, id: string) =>
      main
        .prepare("INSERT INTO audit_log (id, organization_id, action, resource_id) VALUES (?, ?, ?, ?)")
        .bind(`aud_${org}_${action}_${id}`, org, action, id)
        .run();

    it("and deletes nothing that exists nowhere else", async () => {
      await moved("org_blank", 3);
      // The live copy lost everything, however that came about.
      await shard.batch([
        shard.prepare("DELETE FROM secrets_vault"),
        shard.prepare("DELETE FROM reindex_kept"),
        shard.prepare("DELETE FROM message_revisions"),
        shard.prepare("DELETE FROM messages"),
        shard.prepare("DELETE FROM conversations"),
      ]);
      const rows = { conversations: 1, messages: 3, conversation_chunks: 2, conversation_tags: 1, message_revisions: 1, reindex_kept: 1, secrets_vault: 1 };

      // Each table that holds originals is looked at on its own, children first.
      for (const table of ["secrets_vault", "reindex_kept", "message_revisions", "messages", "conversations"] as const) {
        const refusal = `nothing dropped: ${rows[table]} of these ${rows[table]} ${table} rows are not in SHARD_A and no delete of them is logged`;
        await expect(dropAll("org_blank"), table).rejects.toThrow(refusal);
        expect(await count(main, table, "org_blank"), table).toBe(rows[table]);
        const gone = (await main.prepare(`SELECT id FROM ${table} WHERE organization_id = 'org_blank'`).all<{ id: string }>()).results.map((r) => r.id);
        expect((await dropOldCopy(env, "org_blank", { now: later, gone })).deleted).toBe(rows[table]);
      }
    });

    it("takes what the account deleted since the move, and only that", async () => {
      const kept = await moved("org_del", 3);
      const ids = (await main.prepare("SELECT id FROM messages WHERE organization_id = 'org_del' ORDER BY sequence").all<{ id: string }>()).results.map((r) => r.id);
      // The first message has an earlier version and a kept search entry too.
      for (const t of ["message_revisions", "reindex_kept"]) {
        expect((await shard.prepare(`DELETE FROM ${t} WHERE message_id = ?`).bind(ids[0]).run()).meta.changes, t).toBe(1);
      }
      await shard.prepare("DELETE FROM messages WHERE id = ?").bind(ids[0]).run();
      const refusal = /no delete of them is logged/;
      await expect(dropAll("org_del")).rejects.toThrow(refusal);
      expect(await count(main, "messages", "org_del")).toBe(3);

      // Nor does another account's delete, or an entry of another kind.
      await logged("org_del", "message.update", ids[0]);
      await main.prepare("INSERT INTO organizations (id, name) VALUES ('org_other', 'o')").run();
      await logged("org_other", "message.delete", ids[0]);
      await expect(dropAll("org_del")).rejects.toThrow(refusal);
      expect(await count(main, "messages", "org_del")).toBe(3);

      await logged("org_del", "message.delete", ids[0]);
      await dropAll("org_del");
      for (const t of MOVED_TABLES) expect(await count(main, t, "org_del"), t).toBe(0);
      expect(await count(shard, "messages", "org_del")).toBe(2);
      expect((await getConversation(env, testReader("org_del"), kept, 50, 0))?.messages).toHaveLength(2);
    });

    it("does not take a delete that found nothing for one that happened", async () => {
      const conv = await moved("org_miss", 2);
      const auth: AuthContext = { organizationId: "org_miss", apiKeyId: "key_miss", tier: "pro", scopes: ["read", "write", "delete"] };
      const app = new Hono<{ Bindings: Env; Variables: { auth: AuthContext } }>();
      app.use("*", async (c, next) => {
        c.set("auth", auth);
        await next();
      });
      app.route("/api/v1", v1);
      const viaRest = async () => (await app.request(`/api/v1/conversations/${conv}`, { method: "DELETE" }, env)).status;
      const viaTool = async () => {
        let handler!: (args: { conversation_id: string }) => Promise<{ isError?: boolean }>;
        registerDeleteConversation({ registerTool: (_n: string, _o: unknown, h: typeof handler) => (handler = h) } as unknown as McpServer, env, auth);
        return (await handler({ conversation_id: conv })).isError === true;
      };
      const entries = async () =>
        (await main.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE organization_id = 'org_miss' AND action = 'conversation.delete'").first<{ n: number }>())!.n;

      // Gone from the live copy without a delete: the old one has the only copy.
      for (const t of [...MOVED_TABLES].reverse()) await shard.prepare(`DELETE FROM ${t} WHERE organization_id = 'org_miss'`).run();
      expect(await viaRest()).toBe(404);
      expect(await viaTool()).toBe(true);
      expect(await entries()).toBe(0);
      await expect(dropAll("org_miss")).rejects.toThrow(/no delete of them is logged/);

      // One that did happen is logged, on either way in.
      for (const [n, remove] of [[1, async () => expect(await viaRest()).toBe(200)], [2, async () => expect(await viaTool()).toBe(false)]] as const) {
        await shard.prepare("INSERT INTO conversations (id, organization_id) VALUES (?, 'org_miss')").bind(conv).run();
        await remove();
        expect(await entries()).toBe(n);
      }
    });

    // Run each pair of moves in isolation so a slow D1 emulator has the
    // full per-test timeout and failures identify the exact encoding case.
    const bodyCases: Array<[string | null, string | null, string | null, boolean]> = [
      ["r2:raw", "r2:gzip+base64", "plain", false],
      ["r2:gzip+base64", "r2:raw", "gzip", false],
      [null, "r2:raw", null, false],
      // Edited since the move, to a longer text and to a shorter one.
      ["r2:raw", "r2:gzip+base64", "gzip", true],
      ["r2:gzip+base64", "r2:raw", "plain", true],
      ["r2:gzip+base64", null, null, true],
      // Missing in both: nothing the old copy could still say.
      ["r2:raw", "r2:raw", null, true],
    ];
    it.each(bodyCases.map(([was, is, stored, fits], i) => ({ was, is, stored, fits, i })))(
      "checks body encoding $was to $is with $stored in the bucket",
      async ({ was, is, stored, fits, i }) => {
        const object = stored === "gzip"
          ? await encodeContent("a long message about the lighthouse ".repeat(20), "gzip+base64")
          : stored;
        for (const table of ["messages", "message_revisions"]) {
          const org = `org_mark_${table}_${i}`;
          const idIn = (conv: string) => (table === "messages" ? `msg_${conv}_2` : `rev_${conv}`);
          const mark = (db: D1Database, enc: string | null, conv: string) =>
            db.prepare(`UPDATE ${table} SET content_encoding = ?, content = ? WHERE id = ?`).bind(enc, enc ? "" : "inline", idIn(conv)).run();
          const conv = await moved(org, 2, (c) => mark(main, was, c));
          await mark(shard, is, conv);
          const id = idIn(conv);
          const said = `${table} ${was} -> ${is}`;
          if (object !== null) await env.CONTENT.put(`content/${id}`, object);
          if (!fits) {
            await expect(dropAll(org), said).rejects.toThrow(
              new RegExp(`1 of these \\d ${table} rows have text that SHARD_A does not mark the way it is stored.* in gone: ${id}$`),
            );
            expect(await count(main, table, org), said).toBeGreaterThan(0);
            while (!(await dropOldCopy(env, org, { now: later, gone: [id] })).done);
          } else await dropAll(org);
          expect(await count(main, "conversations", org), said).toBe(0);
        }
      },
    );

    it("takes a conversation the account or its retention setting deleted, with everything under it", async () => {
      for (const [org, action] of [["org_gone_a", "conversation.delete"], ["org_gone_b", "conversation.retention_purge"]] as const) {
        const conv = await moved(org, 3);
        for (const t of [...MOVED_TABLES].reverse()) await shard.prepare(`DELETE FROM ${t} WHERE organization_id = ?`).bind(org).run();
        await logged(org, action, conv);
        await dropAll(org);
        for (const t of MOVED_TABLES) expect(await count(main, t, org), `${org} ${t}`).toBe(0);
      }
    });

    it("takes no other account's row along", async () => {
      // What the database deletes with a moved row is what the code expects.
      for (const db of [main, shard]) {
        const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*'").all<{ name: string }>();
        const found: Record<string, { column: string; table: string }> = {};
        for (const { name } of tables.results) {
          const keys = await db.prepare(`PRAGMA foreign_key_list("${name}")`).all<{ table: string; from: string; on_delete: string }>();
          for (const key of keys.results) {
            if (!(MOVED_TABLES as readonly string[]).includes(key.table)) continue;
            expect(found[name], name).toBeUndefined();
            expect(key.on_delete, name).toBe("CASCADE");
            found[name] = { column: key.from, table: key.table };
          }
        }
        expect(found).toEqual(PARENT);
      }

      const conv = await moved("org_host", 2);
      const message = `msg_${conv}_2`;
      await main.prepare("INSERT INTO organizations (id, name) VALUES ('org_guest', 'g')").run();
      const guests: Array<[table: MovedTable, parent: string, columns: string, values: string]> = [
        ["message_revisions", message, "message_id, conversation_id, revision, content", `'${message}', '${conv}', 7, 'mine'`],
        ["messages", conv, "conversation_id, role, content, sequence", `'${conv}', 'user', 'mine', 9`],
        ["conversation_chunks", conv, "conversation_id, chunk_text, start_sequence, end_sequence, vectorize_id", `'${conv}', 'mine', 1, 1, 'v'`],
        ["reindex_kept", conv, "conversation_id, trigger, message_id, sequence, role, unreadable, kept_chunks", `'${conv}', 'edit', 'm', 1, 'user', '[]', '[]'`],
        ["secrets_vault", conv, "conversation_id, secret_type, encrypted_value, iv", `'${conv}', 'api_key', 'enc', 'iv'`],
      ];
      expect(guests.map((g) => g[0]).sort()).toEqual(Object.keys(PARENT).sort());
      for (const [table, parent, columns, values] of guests) {
        await main.prepare(`INSERT INTO ${table} (id, organization_id, ${columns}) VALUES ('guest_row', 'org_guest', ${values})`).run();
        await expect(dropAll("org_host"), table).rejects.toThrow(`${table} guest_row of org_guest hangs on ${parent}, and would be deleted with it`);
        expect(await count(main, table, "org_guest"), table).toBe(1);
        expect(await count(main, PARENT[table]!.table, "org_host"), table).toBeGreaterThan(0);
        await main.prepare(`DELETE FROM ${table} WHERE id = 'guest_row'`).run();
      }
      await dropAll("org_host");
      expect(await count(main, "conversations", "org_host")).toBe(0);
    });

    it("in pages of a size that does not hold the database", async () => {
      await moved("org_pages", 2);
      const sizes = new Map<string, number>();
      const probes: Array<{ db: D1Database; sql: string; params: unknown[] }> = [];
      const watching = (db: D1Database) => new Proxy(db, {
        get(target, key) {
          if (key !== "prepare") return (Reflect.get(target, key) as () => unknown).bind(target);
          return (sql: string) => {
            if (sql.includes("CROSS JOIN") && sql.includes("json_each")) {
              return { bind: (...params: unknown[]) => {
                probes.push({ db, sql, params });
                return target.prepare(sql).bind(...params);
              } };
            }
            const table = /^SELECT rowid AS rid.* FROM (\w+) /.exec(sql)?.[1];
            const stmt = target.prepare(sql);
            if (!table) return stmt;
            return { bind: (org: string, limit: number) => (sizes.set(table, limit), stmt.bind(org, limit)) };
          };
        },
      });
      const watched = { ...env, DB: watching(main), SHARD_A: watching(shard) } as Env;
      while (!(await dropOldCopy(watched, "org_pages", { now: later })).done);
      // Explain the real guarded statements as well as measuring the read sizes.
      expect(probes.filter((p) => p.db === main)).toHaveLength(7);
      expect(probes.filter((p) => p.db === shard)).toHaveLength(5);
      for (const { db, sql, params } of probes) {
        const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>()).results.map((p) => p.detail);
        expect(plan.some((d) => db === main ? /^SEARCH t USING INTEGER PRIMARY KEY/.test(d) : /^SEARCH t USING INDEX .*\(id=\?\)/.test(d)), plan.join(" | ")).toBe(true);
        expect(plan.filter((d) => /^SCAN (t|c|m|p)\b/.test(d))).toEqual([]);
      }
      expect(Object.fromEntries(sizes)).toEqual({
        conversations: 200,
        messages: 500,
        conversation_chunks: 25,
        conversation_tags: 200,
        message_revisions: 200,
        reindex_kept: 200,
        secrets_vault: 200,
      });
    });

    it("finds every row by an index, in both databases", async () => {
      const plan = async (db: D1Database, sql: string, ...values: unknown[]) =>
        (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...values).all<{ detail: string }>()).results
          .map((r) => r.detail)
          .filter((d) => !/^(LIST SUBQUERY|SCAN json_each|CREATE BLOOM FILTER)/.test(d))
          .join(" | ");
      const list = "(SELECT value FROM json_each(?))";
      for (const t of ["conversations", "messages", "message_revisions", "reindex_kept", "secrets_vault"]) {
        expect(await plan(shard, `SELECT id FROM ${t} WHERE id IN ${list}`, "[]"), t).toMatch(new RegExp(`^SEARCH ${t} USING COVERING INDEX sqlite_autoindex_${t}_1 \\(id=\\?\\)$`));
      }
      for (const t of ["messages", "conversation_chunks", "message_revisions", "reindex_kept", "secrets_vault"] as const) {
        const { column } = PARENT[t]!;
        expect(await plan(main, `SELECT id FROM ${t} WHERE ${column} IN ${list} LIMIT 1`, "[]"), t).toMatch(new RegExp(`^SEARCH ${t} USING INDEX \\w+ \\(${column}=\\?\\)$`));
      }
      for (const t of MOVED_TABLES) {
        expect(await plan(main, `SELECT rowid AS rid FROM ${t} WHERE organization_id = ? LIMIT ?`, "o", 1), t).toMatch(/^SEARCH \w+ USING (COVERING )?INDEX \w+ \(organization_id=\?\)$/);
        expect(await plan(main, `DELETE FROM ${t} WHERE rowid IN ${list}`, "[]"), t).toMatch(new RegExp(`^SEARCH ${t} USING INTEGER PRIMARY KEY \\(rowid=\\?\\)`));
      }
    });
  });

  it("rejects an in-flight write between the final check and the route switch", async () => {
    await seeded("org_gapless", 2);
    await startMove(env, "org_gapless", "SHARD_A");
    await copyAll("org_gapless");
    await pauseMove(env, "org_gapless");
    const racing = new Proxy(main, {
      get(target, key) {
        if (key !== "prepare") return (Reflect.get(target, key) as () => unknown).bind(target);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.includes("SET binding = ?")) return stmt;
          return {
            bind: (...values: unknown[]) => ({
              run: async () => {
                await expect(main.prepare(
                  "INSERT OR IGNORE INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES ('msg_gapless', 'conv_org_gapless', 'org_gapless', 'user', 'late', 3)",
                ).run()).rejects.toThrow(/ENGRAM_MOVE_SEALED/);
                return stmt.bind(...values).run();
              },
            }),
          };
        };
      },
    });
    const done = await finishMove({ ...env, DB: racing } as Env, "org_gapless", aMinuteOn());
    expect(done).toMatchObject({ home: "SHARD_A", late: 0 });
    expect(await count(main, "messages", "org_gapless")).toBe(2);
    expect(await count(shard, "messages", "org_gapless")).toBe(2);
  });

  it("protects all seven tables even through cascades, changes of owner, and a move back from a shard", async () => {
    const org = "org_seal";
    await seeded(org);
    await seeded("org_else");
    await startMove(env, org, "SHARD_A");
    await copyAll(org);
    await endMove(org);
    for (const table of MOVED_TABLES) {
      expect(await count(main, table, org)).toBeGreaterThan(0);
      await expect(main.prepare(`DELETE FROM ${table} WHERE organization_id = ?`).bind(org).run()).rejects.toThrow(/ENGRAM_MOVE_SEALED/);
      await expect(main.prepare(`UPDATE ${table} SET organization_id = 'org_else' WHERE organization_id = ?`).bind(org).run()).rejects.toThrow(/ENGRAM_MOVE_SEALED/);
    }
    await expect(main.prepare("UPDATE messages SET organization_id = ? WHERE organization_id = 'org_else'").bind(org).run()).rejects.toThrow(/ENGRAM_MOVE_SEALED/);
    await main.prepare("UPDATE messages SET content='ok' WHERE organization_id='org_else'").run();
    const later = new Date(Date.now() + 8 * 86_400_000);
    while (!(await dropOldCopy(env, org, { now: later })).done);
    await startMove(env, org, "DB");
    await copyAll(org);
    expect((await endMove(org)).home).toBe("DB");
    await expect(shard.prepare("DELETE FROM messages WHERE organization_id = ?").bind(org).run()).rejects.toThrow(/ENGRAM_MOVE_SEALED/);
    expect(await count(main, "messages", org)).toBe(3);
  });

  it("does not pause a writer touching shared objects and refuses new writers while paused", async () => {
    const org = "org_writing";
    await seeded(org);
    await startMove(env, org, "SHARD_A");
    await withOrgWriter(env, org, async () => {
      await expect(pauseMove(env, org)).rejects.toThrow(/active writes/);
      expect((await currentMove(env, org)).paused).toBe(false);
    });
    await pauseMove(env, org);
    await expect(deleteConversation(env, org, "conv_org_writing")).rejects.toBeInstanceOf(OrgMovingError);
    expect(await count(main, "org_move_writers", org)).toBe(0);
    expect(await count(main, "messages", org)).toBe(3);
    await expect(finishMove(env, org, aMinuteOn())).rejects.toThrow(/copies differ/);
    await abortMove(env, org);
    await main.prepare("UPDATE messages SET content='ok' WHERE organization_id = ?").bind(org).run();
  });

  it("resumes the original account and continues to track changes after a failed finish", async () => {
    const org = "org_resume";
    await seeded(org);
    await startMove(env, org, "SHARD_A");
    await copyAll(org);
    await pauseMove(env, org);
    walkerAnswer = () => new Response("unavailable", { status: 503 });
    await expect(finishMove(env, org, aMinuteOn())).rejects.toThrow(/walker/);
    await expect(main.prepare("UPDATE messages SET content = 'blocked' WHERE organization_id = ?").bind(org).run())
      .rejects.toThrow(/ENGRAM_MOVE_SEALED/);
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);
    const res = await app.request("/admin/org-move/resume", { method: "POST", body: JSON.stringify({ org }) }, env);
    expect(await res.json()).toMatchObject({ home: "DB", state: "live", to: "SHARD_A" });
    expect((await resumeMove(env, org)).paused).toBe(false);
    expect(await count(shard, "messages", org)).toBe(3);
    await main.prepare("UPDATE messages SET content='updated' WHERE organization_id = ?").bind(org).run();
    expect(await count(main, "org_move_changes", org)).toBe(3);
    walkerAnswer = () => Response.json({ dailyFrom: null });
    await endMove(org);
    expect(await shard.prepare("SELECT count(*) AS n FROM messages WHERE content='updated'").first("n")).toBe(3);
    await expect(resumeMove(env, org)).rejects.toThrow(/not being moved/);
  });

  it("never flips without the change watch, even with identical counts", async () => {
    const org = "org_blind";
    await seeded(org);
    await startMove(env, org, "SHARD_A");
    await copyAll(org);
    await pauseMove(env, org);
    await main.prepare("DELETE FROM org_move_watch WHERE organization_id = ?").bind(org).run();
    await expect(finishMove(env, org, aMinuteOn())).rejects.toThrow(/watch is missing/);
    expect((await currentMove(env, org)).paused).toBe(true);
  });

  it("serializes operator requests per account and releases the claim after a failed operation", async () => {
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);
    await expect(withMoveCommand(main, "org_one", "copy", async () => {
      const busy = await app.request("/admin/org-move/pause", {
        method: "POST", body: JSON.stringify({ org: "org_one" }),
      }, env);
      expect(busy.status).toBe(409);
      expect(await busy.text()).toContain("another move step");
      await withMoveCommand(main, "org_two", "copy", async () => {});
      throw new Error("injected failure");
    })).rejects.toThrow("injected failure");
    expect(await count(main, "org_move_commands", "org_one")).toBe(0);
  });

  it("erasing a deleted account takes the old copy too, without waiting out the week", async () => {
    await seeded("org_gone", 3);
    await startMove(env, "org_gone", "SHARD_A");
    await copyAll("org_gone");
    await endMove("org_gone");
    // Even one that a late save reached: the account is gone, and so is that.
    await landLate("org_gone", "msg_gone_late", 4);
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

  it("does not erase an account while a move is open: its half-made copy would be forgotten", async () => {
    await seeded("org_open", 2);
    await startMove(env, "org_open", "SHARD_A");
    await copyAll("org_open");
    await main.prepare("UPDATE organizations SET deleted_at = datetime('now', '-31 days') WHERE id = 'org_open'").run();
    const purgeEnv = { ...env, VECTORIZE: { deleteByIds: async () => ({ mutationId: "m" }) } } as unknown as Env;
    const failures: Array<{ id: string; error: string }> = [];
    expect(await purgeDeletedOrganizations(purgeEnv, failures)).toBe(0);
    expect(failures).toEqual([{ id: "org_open", error: expect.stringMatching(/still being moved to SHARD_A; abort the move/) }]);
    expect(await count(shard, "messages", "org_open")).toBe(2);
    expect(await count(main, "messages", "org_open")).toBe(2);
    expect(await count(main, "conversation_chunks", "org_open")).toBe(2);

    await abortMove(env, "org_open");
    failures.length = 0;
    expect(await purgeDeletedOrganizations(purgeEnv, failures)).toBe(1);
    expect(failures).toEqual([]);
    for (const table of MOVED_TABLES) {
      expect(await count(main, table, "org_open")).toBe(0);
      expect(await count(shard, table, "org_open")).toBe(0);
    }
    expect(await main.prepare("SELECT COUNT(*) AS n FROM organizations WHERE id = 'org_open'").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("a job told to go on keeps to the database it was started on", async () => {
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);
    const hint = async (path: string) => ((await (await app.request(path, { method: "POST" }, env)).json()) as { hint?: string }).hint;
    await seeded("org_hint", 1);
    for (const db of [main, shard]) {
      await db.prepare("INSERT INTO conversations (rowid, id, organization_id) VALUES (900, 'conv_far', 'org_hint')").run();
    }
    expect(await hint("/admin/reindex-tags?pages=1&db=SHARD_A")).toBe("POST /admin/reindex-tags?after=500&pages=1&db=SHARD_A");
    expect(await hint("/admin/reindex-tags?pages=1")).toBe("POST /admin/reindex-tags?after=500&pages=1");
    await shard
      .prepare(
        `INSERT INTO conversation_chunks (rowid, id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id)
         VALUES (7, 'chk_far', 'conv_far', 'org_hint', 'a lighthouse', 1, 1, 'vec_far')`,
      )
      .run();
    expect(await hint("/admin/backfill-fts?batch=10&db=SHARD_A")).toBe("POST /admin/backfill-fts?batch=10&after=7&db=SHARD_A");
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
    const early = await post("finish", { org: "org_http" });
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ error: expect.stringMatching(/paused less than a minute ago/) });
    await main.prepare("UPDATE org_databases SET updated_at = datetime('now', '-61 seconds') WHERE organization_id = 'org_http'").run();
    const fin = await post("finish", { org: "org_http" });
    expect(await fin.json()).toMatchObject({ ok: true, home: "SHARD_A" });
    expect((await post("start", { to: "SHARD_A" })).status).toBe(400);
    for (const seen of ["9", -1, 1.5]) expect((await post("drop", { org: "org_http", seen })).status).toBe(400);
    for (const gone of ["msg_1", [1], { 0: "msg_1" }]) expect((await post("drop", { org: "org_http", gone })).status).toBe(400);
    await landLate("org_http", "msg_http_late", 2);
    await main.prepare("UPDATE org_databases SET updated_at = datetime('now', '-8 days') WHERE organization_id = 'org_http'").run();
    const refused = await post("drop", { org: "org_http" });
    expect(refused.status).toBe(409);
    const seen = Number(/pass seen: (\d+)/.exec(((await refused.json()) as { error: string }).error)?.[1]);
    const dropped = async (body: object) => {
      let r: Response;
      do r = await post("drop", { org: "org_http", ...body });
      while (r.status === 200 && !((await r.clone().json()) as { done: boolean }).done);
      return r;
    };
    const only = await dropped({ seen });
    expect(only.status).toBe(409);
    expect(await only.json()).toMatchObject({ error: expect.stringMatching(/1 of these 2 messages rows .* in gone: msg_http_late$/) });
    expect(await (await dropped({ gone: ["msg_http_late"] })).json()).toEqual({ from: "DB", deleted: 0, done: true });
    expect(await count(main, "conversations", "org_http")).toBe(0);
  });

  describe("transactional cleanup of an inactive database", () => {
    const now = new Date(Date.now() + 8 * 86_400_000);
    const moved = async (org: string) => {
      const conv = await seeded(org, 2);
      await startMove(env, org, "SHARD_A");
      await copyAll(org, 20);
      await endMove(org);
      return conv;
    };
    // Simulate a competing write after all JS reads, just before D1 begins
    // the deletion transaction. No production lock or guard is mocked out.
    const racing = (db: D1Database, inject: () => Promise<unknown>, batch = 1) =>
      new Proxy(db, {
        get(target, key) {
          if (key !== "batch") return (Reflect.get(target, key) as () => unknown).bind(target);
          return async (statements: D1PreparedStatement[]) => {
            if (--batch === 0) await inject();
            return target.batch(statements);
          };
        },
      });

    it("retains the log and old page when a legacy writer arrives after inspection, then reseals between pages", async () => {
      const org = "org_page_late";
      await moved(org);
      const db = racing(main, () => landLate(org, "late_after_read", 3));
      await expect(dropOldCopy({ ...env, DB: db }, org, { now, seen: Number.MAX_SAFE_INTEGER })).rejects.toThrow(/nothing dropped/);
      expect(await count(main, "secrets_vault", org)).toBe(1);
      expect(await count(main, "org_move_changes", org)).toBe(1);
      await expect(dropOldCopy(env, org, { now })).rejects.toThrow(/late_after_read/);
      const log = await main.prepare("SELECT seq FROM org_move_changes WHERE organization_id = ?").bind(org).first<{ seq: number }>();
      expect((await dropOldCopy(env, org, { now, seen: log!.seq })).deleted).toBe(1);
      expect(await count(main, "org_move_changes", org)).toBe(0);
      await expect(main.prepare("DELETE FROM messages WHERE organization_id = ?").bind(org).run()).rejects.toThrow(/ENGRAM_MOVE_SEALED/);
      expect(await count(main, "messages", org)).toBe(3);
    });

    it("never clears the route when an empty copy grows or a different route wins", async () => {
      const org = "org_drop_empty";
      await main.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(org, org).run();
      await startMove(env, org, "SHARD_A");
      await endMove(org);
      const db = racing(main, () => main.batch([
        main.prepare("UPDATE org_move_watch SET sealed = 0 WHERE organization_id = ?").bind(org),
        main.prepare("INSERT INTO conversations (id, organization_id) VALUES ('added_at_end', ?)").bind(org),
      ]));
      await expect(dropOldCopy({ ...env, DB: db }, org, { now })).rejects.toThrow(/nothing dropped/);
      expect(await catalogRow(org)).toMatchObject({ moved_from: "DB" });
      expect(await count(main, "org_move_changes", org)).toBe(1);
      expect(await count(main, "conversations", org)).toBe(1);

      const other = "org_drop_moved";
      await moved(other);
      const changed = racing(main, () => main.prepare("UPDATE org_databases SET binding = 'DB' WHERE organization_id = ?").bind(other).run());
      await expect(dropOldCopy({ ...env, DB: changed }, other, { now })).rejects.toThrow(/nothing dropped/);
      expect(await count(main, "secrets_vault", other)).toBe(1);
      expect(await count(main, "org_move_watch", other)).toBe(1);
    });

    it("requires the same owner and parent, and rejects unrelated and pre-switch audit records", async () => {
      const org = "org_drop_audit";
      const conv = await moved(org);
      await shard.batch([
        shard.prepare("INSERT INTO conversations (id, organization_id) VALUES ('other_conv', ?)").bind(org),
        shard.prepare("UPDATE secrets_vault SET conversation_id = 'other_conv' WHERE organization_id = ?").bind(org),
      ]);
      await expect(dropOldCopy(env, org, { now })).rejects.toThrow(/no delete of them is logged/);
      await shard.prepare("UPDATE secrets_vault SET conversation_id = ?, organization_id = 'other_owner'").bind(conv).run();
      await main.batch([
        main.prepare("INSERT INTO audit_log (id, organization_id, action, resource_id) VALUES ('wrong_type', ?, 'message.delete', ?)").bind(org, conv),
        main.prepare("INSERT INTO audit_log (id, organization_id, action, resource_id) VALUES ('wrong_reference', ?, 'conversation.delete', ?)").bind(org, `sec_${conv}`),
        main.prepare("INSERT INTO audit_log (id, organization_id, action, resource_id, created_at) VALUES ('stale', ?, 'conversation.delete', ?, datetime('now', '-1 day'))").bind(org, conv),
      ]);
      await expect(dropOldCopy(env, org, { now })).rejects.toThrow(/no delete of them is logged/);
      expect(await count(main, "secrets_vault", org)).toBe(1);
      expect(await count(shard, "secrets_vault", "other_owner")).toBe(1);
    });

    it("an abort cannot erase a different row that reused a page's rowid", async () => {
      const org = "org_drop_reuse";
      const conv = await seeded(org);
      await startMove(env, org, "SHARD_A");
      await copyAll(org, 20);
      const target = racing(shard, () => shard.batch([
        shard.prepare("DELETE FROM secrets_vault WHERE organization_id = ?").bind(org),
        shard.prepare("INSERT INTO secrets_vault (id, organization_id, conversation_id, secret_type, encrypted_value, iv) VALUES ('replacement', 'guest', ?, 'api_key', 'enc', 'iv')").bind(conv),
      ]));
      await expect(abortMove({ ...env, SHARD_A: target } as Env, org)).rejects.toThrow(/nothing dropped/);
      expect(await count(shard, "secrets_vault", "guest")).toBe(1);
      expect(await catalogRow(org)).toMatchObject({ state: "live", binding: "DB", moved_from: "SHARD_A" });
    });

    it("an abort refuses an entire parent page when a new dependent appears just before deletion", async () => {
      const org = "org_drop_guard";
      const conv = await seeded(org);
      await startMove(env, org, "SHARD_A");
      await copyAll(org, 20);
      // The first five pages clear the five child tables. The sixth is messages.
      const target = racing(shard, () => shard.prepare(
        "INSERT INTO message_revisions (id, message_id, conversation_id, organization_id, revision, content) VALUES ('guest_revision', ?, ?, 'guest', 2, 'keep')",
      ).bind(`msg_${conv}_1`, conv).run(), 6);
      await expect(abortMove({ ...env, SHARD_A: target } as Env, org)).rejects.toThrow(/guest_revision of guest hangs on/);
      expect(await count(shard, "message_revisions", "guest")).toBe(1);
      expect(await count(shard, "messages", org)).toBe(3);
      expect(await count(main, "messages", org)).toBe(3);
    });

    it("keeps both chunk metadata and postings when another account claims the keyword row", async () => {
      const org = "org_drop_collision";
      const conv = await moved(org);
      const rid = ftsRowid(`chk_${conv}_inline`);
      await seeded("org_fts_else");
      for (let i = 0; i < 4; i++) await dropOldCopy(env, org, { now });
      const db = racing(main, () => main.prepare(
        "UPDATE conversation_chunks SET fts_rowid = ? WHERE id = 'chk_conv_org_fts_else_inline'",
      ).bind(rid).run());
      await expect(dropOldCopy({ ...env, DB: db }, org, { now })).rejects.toThrow(/shared by multiple chunks/);
      expect(await count(main, "conversation_chunks", org)).toBe(2);
      expect(await main.prepare("SELECT 1 AS x FROM chunks_fts_v2 WHERE rowid = ?").bind(rid).first()).toEqual({ x: 1 });

      // A posting can belong to the other account even if its metadata is gone.
      await main.batch([
        main.prepare("UPDATE conversation_chunks SET fts_rowid = NULL WHERE organization_id = 'org_fts_else'"),
        main.prepare("DELETE FROM chunks_fts_v2 WHERE rowid = ?").bind(rid),
        main.prepare("INSERT INTO chunks_fts_v2 (rowid, chunk_text, org) VALUES (?, 'theirs', ?)").bind(rid, orgFtsToken("org_fts_else")),
      ]);
      await expect(dropOldCopy(env, org, { now })).rejects.toThrow(/nothing dropped/);
      expect(await count(main, "conversation_chunks", org)).toBe(2);
      expect(await main.prepare("SELECT 1 AS x FROM chunks_fts_v2 WHERE rowid = ? AND org MATCH ?").bind(rid, orgFtsToken("org_fts_else")).first()).toEqual({ x: 1 });
    });
  });
});
