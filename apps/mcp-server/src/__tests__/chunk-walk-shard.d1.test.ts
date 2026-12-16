import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import { runChunkClearBatch, runChunkMoverBatch } from "../services/chunk-mover.js";
import { CHUNK_R2_ENCODING, chunkObjectKey } from "../services/chunk-store.js";
import { residenceIn } from "../services/shards.js";
import { withPageWriters } from "../services/move-writers.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * Chunk walks with a shard bound (engram#394), against real SQLite and R2
 * (Miniflare): a walk reads one database's rows by that database's rowids,
 * and steps over the rows of an organization whose data is in another one
 * (engram#864).
 */
describe("chunk walks with a shard bound (engram#394, engram#864), against real SQLite and R2", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;
  let chunks: R2Bucket;
  let env: Env;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "walk-main", SHARD_A: "walk-shard" },
      r2Buckets: { CHUNKS: "walk-chunks" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    await applyAllMigrations(main);
    await applyShardMigrations(shard);
    await main
      .prepare("INSERT INTO organizations (id, name) VALUES ('org_main', 'm'), ('org_moved', 'x'), ('org_moving', 'y')")
      .run();
    env = { DB: main, SHARD_A: shard, CHUNKS: chunks } as unknown as Env;
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    for (const db of [main, shard]) {
      await db.batch([db.prepare("DELETE FROM conversation_chunks"), db.prepare("DELETE FROM conversations")]);
    }
    await main.prepare("DELETE FROM org_databases").run();
    for (const o of (await chunks.list()).objects) await chunks.delete(o.key);
  });

  /** A conversation `conv` of `org` in `db`, with one chunk: its text inline, or cleared to R2. */
  async function seed(
    db: D1Database,
    org: string,
    conv: string,
    { inline = true, object = true }: { inline?: boolean; object?: boolean } = {},
  ): Promise<void> {
    await db.batch([
      db.prepare("INSERT INTO conversations (id, organization_id) VALUES (?, ?)").bind(conv, org),
      db
        .prepare(
          `INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, chunk_encoding,
                                            start_sequence, end_sequence, vectorize_id, created_at)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?, datetime('now', '-3 days'))`,
        )
        .bind(`chk_${conv}`, conv, org, inline ? textOf(conv) : "", inline ? null : CHUNK_R2_ENCODING, `vec_${conv}`),
    ]);
    if (object) await chunks.put(keyOf(conv), textOf(conv));
  }
  const textOf = (conv: string) => `text of ${conv}`;
  const keyOf = (conv: string) => chunkObjectKey(conv, `chk_${conv}`);
  const stored = async (conv: string) => (await (await chunks.get(keyOf(conv)))?.text()) ?? null;
  const column = async (db: D1Database, conv: string) =>
    (await db.prepare("SELECT chunk_text AS t FROM conversation_chunks WHERE id = ?").bind(`chk_${conv}`).first<{ t: string }>())?.t;
  const top = async (db: D1Database) =>
    (await db.prepare("SELECT MAX(rowid) AS r FROM conversation_chunks").first<{ r: number }>())!.r;
  const home = (org: string, binding: string, movingTo: string | null, movedFrom: string | null, state = "live") =>
    main
      .prepare("INSERT INTO org_databases (organization_id, binding, state, moving_to, moved_from) VALUES (?, ?, ?, ?, ?)")
      .bind(org, binding, state, movingTo, movedFrom)
      .run();
  const onShard = () => ({ binding: "SHARD_A", db: shard });

  it("holds a ticket per distinct writer and refuses the whole page if a home changed", async () => {
    const page = ["org_main", "org_main", "org_moved"].map((organization_id) => ({ organization_id }));
    const writers = async () => (await main.prepare(
      "SELECT organization_id FROM org_move_writers ORDER BY organization_id",
    ).all<{ organization_id: string }>()).results.map((r) => r.organization_id);
    await withPageWriters(env, "DB", page, async () => {
      expect(await writers()).toEqual(["org_main", "org_moved"]);
    });
    expect(await writers()).toEqual([]);
    await home("org_moved", "SHARD_A", null, "DB");
    let wrote = false;
    await expect(withPageWriters(env, "DB", page, async () => { wrote = true; })).rejects.toThrow(/being moved/);
    expect(wrote).toBe(false);
    expect(await writers()).toEqual([]);
    // It is still the right database, but a pause won the race.
    await main.prepare("UPDATE org_databases SET state = 'moving' WHERE organization_id = 'org_moved'").run();
    await expect(withPageWriters(env, "SHARD_A", page.slice(2), async () => { wrote = true; })).rejects.toThrow(/being moved/);
    expect(wrote).toBe(false);
    expect(await writers()).toEqual([]);
  });

  it("copies the shard's chunks and none of the main database's", async () => {
    await seed(main, "org_main", "conv_main", { object: false });
    await seed(shard, "org_moved", "conv_moved", { object: false });
    await home("org_moved", "SHARD_A", null, "DB");

    const b = await runChunkMoverBatch(env, { mode: "copy", after: 0, on: onShard() });
    expect(b).toMatchObject({ scanned: 1, copied: 1, elsewhere: 0 });
    expect(await stored("conv_moved")).toBe(textOf("conv_moved"));
    expect(await stored("conv_main")).toBeNull();

    // Without a database named, the walk is the main database's.
    expect(await runChunkMoverBatch(env, { mode: "copy", after: 0 })).toMatchObject({ scanned: 1, copied: 1 });
    expect(await stored("conv_main")).toBe(textOf("conv_main"));
  });

  describe("the copy a finished move left behind", () => {
    // After the move the organization deleted conv_gone and conv_lost: their
    // rows went from the shard and their text from R2. The old copy still
    // has both, one with its text inline and one cleared before the move.
    beforeEach(async () => {
      await seed(main, "org_moved", "conv_kept");
      await seed(main, "org_moved", "conv_gone", { object: false });
      await seed(main, "org_moved", "conv_lost", { inline: false, object: false });
      await seed(main, "org_main", "conv_main");
      await seed(shard, "org_moved", "conv_kept");
      await home("org_moved", "SHARD_A", null, "DB");
    });

    it("is stepped over by a clear, which would otherwise stop on a row it took for lost", async () => {
      const b = await runChunkClearBatch(env, { after: 0, upto: await top(main) });
      expect(b).toMatchObject({ scanned: 4, elsewhere: 3, cleared: 1, lost: 0, missing: 0, done: true, problems: [] });
      // It is dropped as it is, so the next nightly clear need not come back for it.
      expect(b.firstYoung).toBeUndefined();
      expect(await column(main, "conv_kept")).toBe(textOf("conv_kept"));
      expect(await column(main, "conv_main")).toBe("");
    });

    it("does not bring back text the organization deleted, in a copy or a repairing verify", async () => {
      for (const opts of [{ mode: "copy" }, { mode: "verify", repair: true }] as const) {
        const b = await runChunkMoverBatch(env, { ...opts, after: 0 });
        expect(b, opts.mode).toMatchObject({ scanned: 4, elsewhere: 3, lost: 0, missing: 0, rebuilt: 0, done: true });
        expect(await stored("conv_gone"), opts.mode).toBeNull();
        expect(await stored("conv_lost"), opts.mode).toBeNull();
      }
    });

    it("leaves the organization's own rows to the shard's walk", async () => {
      const b = await runChunkClearBatch(env, { after: 0, upto: await top(shard), on: onShard() });
      expect(b).toMatchObject({ scanned: 1, cleared: 1, elsewhere: 0 });
      expect(await column(shard, "conv_kept")).toBe("");
      expect(await stored("conv_kept")).toBe(textOf("conv_kept"));
    });
  });

  describe("the copy a move is still making", () => {
    // org_moving reads and writes the main database. The shard holds part of
    // it, and conv_lost was deleted since it was copied: the move catches up
    // with that later.
    beforeEach(async () => {
      await seed(shard, "org_moved", "conv_moved");
      await seed(shard, "org_moving", "conv_part");
      await seed(shard, "org_moving", "conv_lost", { inline: false, object: false });
      await seed(main, "org_moving", "conv_part");
      await home("org_moved", "SHARD_A", null, "DB");
      await home("org_moving", "DB", "SHARD_A", null);
    });

    it("is stepped over, and the next nightly clear starts below it", async () => {
      const first = await shard
        .prepare("SELECT rowid AS r FROM conversation_chunks WHERE id = 'chk_conv_part'")
        .first<{ r: number }>();
      const b = await runChunkClearBatch(env, { after: 0, upto: await top(shard), on: onShard() });
      expect(b).toMatchObject({ scanned: 3, cleared: 1, elsewhere: 2, lost: 0, young: 0 });
      expect(b.firstYoung).toBe(first!.r);
      expect(await column(shard, "conv_part")).toBe(textOf("conv_part"));
    });

    it("leaves the organization's rows in the main database to that walk, as before the move", async () => {
      expect(await runChunkClearBatch(env, { after: 0, upto: await top(main) })).toMatchObject({
        scanned: 1,
        cleared: 1,
        elsewhere: 0,
      });
    });
  });

  it("steps over rows on a shard of an organization the catalog does not place there", async () => {
    // What an abandoned move can leave: no catalog row means the main database.
    await seed(shard, "org_main", "conv_stray", { inline: false, object: false });
    const b = await runChunkClearBatch(env, { after: 0, upto: await top(shard), on: onShard() });
    expect(b).toMatchObject({ scanned: 1, elsewhere: 1, lost: 0 });
    expect(b.firstYoung).toBeUndefined();
  });

  it("leaves a paused organization's rows alone in both databases, and comes back for them", async () => {
    // A change made now would have to be caught up before the move can finish.
    await seed(main, "org_main", "conv_main");
    await seed(main, "org_moving", "conv_paused");
    await seed(shard, "org_moving", "conv_paused");
    await home("org_moving", "DB", "SHARD_A", null, "moving");
    const at = (db: D1Database) =>
      db.prepare("SELECT rowid AS r FROM conversation_chunks WHERE id = 'chk_conv_paused'").first<{ r: number }>();

    const b = await runChunkClearBatch(env, { after: 0, upto: await top(main) });
    expect(b).toMatchObject({ scanned: 2, cleared: 1, elsewhere: 1, firstYoung: (await at(main))!.r });
    const onTarget = await runChunkClearBatch(env, { after: 0, upto: await top(shard), on: onShard() });
    expect(onTarget).toMatchObject({ scanned: 1, cleared: 0, elsewhere: 1, firstYoung: (await at(shard))!.r });
    expect(await column(main, "conv_paused")).toBe(textOf("conv_paused"));

    // The move is given up: the rows are the main database's to walk again.
    await main.prepare("UPDATE org_databases SET state = 'live', moving_to = NULL WHERE organization_id = 'org_moving'").run();
    expect(await runChunkClearBatch(env, { after: b.firstYoung! - 1, upto: await top(main) })).toMatchObject({ cleared: 1, elsewhere: 0 });
  });

  it("still reports a lost body while the account can be restored", async () => {
    await seed(main, "org_main", "conv_restore", { inline: false, object: false });
    await main.prepare("UPDATE organizations SET deleted_at = datetime('now', '-1 day') WHERE id = 'org_main'").run();
    try {
      expect(await runChunkClearBatch(env, { after: 0, upto: 100 })).toMatchObject({
        lost: 1, raced: 0, problems: ["chk_conv_restore"],
      });
    } finally {
      await main.prepare("UPDATE organizations SET deleted_at = NULL WHERE id = 'org_main'").run();
    }
  });

  it("does not take what is left of an account being erased for lost text", async () => {
    // The purge removes the objects first. When it fails after that, the rows
    // are still there as the nightly clear starts, and stopped it for good.
    await main.prepare("INSERT INTO organizations (id, name, deleted_at) VALUES ('org_erased', 'e', datetime('now', '-31 days'))").run();
    for (const [db, live, on] of [[main, "org_main", undefined], [shard, "org_moved", onShard()]] as const) {
      const n = on ? "shard" : "main";
      if (on) for (const org of [live, "org_erased"]) await home(org, "SHARD_A", null, null);
      await seed(db, "org_erased", `conv_erased_${n}`, { inline: false, object: false });
      await seed(db, live, `conv_live_${n}`, { inline: false });
      for (const walk of [
        () => runChunkClearBatch(env, { after: 0, upto: 100, on }),
        () => runChunkMoverBatch(env, { mode: "verify", repair: true, after: 0, on }),
      ]) {
        expect(await walk(), n).toMatchObject({ scanned: 2, clearedOk: 1, raced: 1, lost: 0, rebuilt: 0, problems: [], done: true });
      }
      // Anyone else's missing text still counts, on the same page.
      await chunks.delete(keyOf(`conv_live_${n}`));
      expect(await runChunkClearBatch(env, { after: 0, upto: 100, on }), n).toMatchObject({ raced: 1, lost: 1, problems: [`chk_conv_live_${n}`] });
    }
    await main.prepare("DELETE FROM organizations WHERE id = 'org_erased'").run();
  });

  it.each([{ success: true }, { success: true, results: [] }])("does nothing with a page when the catalog's answer has no rows: %j", async (answer) => {
    await seed(main, "org_moved", "conv_gone", { object: false });
    await home("org_moved", "SHARD_A", null, "DB");
    const silent = new Proxy(main, {
      get(target, key) {
        if (key !== "prepare") return (Reflect.get(target, key) as () => unknown).bind(target);
        return (sql: string) => (sql.includes("org_databases") ? { all: async () => answer } : target.prepare(sql));
      },
    });
    const blind = { ...env, DB: silent } as Env;
    await expect(runChunkMoverBatch(blind, { mode: "copy", after: 0 })).rejects.toThrow(/returned no rows/);
    await expect(runChunkClearBatch(blind, { after: 0, upto: await top(main) })).rejects.toThrow(/returned no rows/);
    expect(await stored("conv_gone")).toBeNull();
  });

  it("with no shard bound, every row is here and the catalog is not read", async () => {
    const unread = { prepare: () => { throw new Error("read"); } } as unknown as D1Database;
    const residence = await residenceIn({ DB: unread } as unknown as Env, "DB");
    expect(residence("org_any")).toBe("here");
  });
});
