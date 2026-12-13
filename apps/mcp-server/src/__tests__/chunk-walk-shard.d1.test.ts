import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import { runChunkClearBatch, runChunkMoverBatch } from "../services/chunk-mover.js";
import { CHUNK_R2_ENCODING, chunkObjectKey } from "../services/chunk-store.js";
import { residenceIn } from "../services/shards.js";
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
  const home = (org: string, binding: string, movingTo: string | null, movedFrom: string | null) =>
    main
      .prepare("INSERT INTO org_databases (organization_id, binding, state, moving_to, moved_from) VALUES (?, ?, 'live', ?, ?)")
      .bind(org, binding, movingTo, movedFrom)
      .run();
  const onShard = () => ({ binding: "SHARD_A", db: shard });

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

  it("with no shard bound, every row is here and the catalog is not read", async () => {
    const unread = { prepare: () => { throw new Error("read"); } } as unknown as D1Database;
    const residence = await residenceIn({ DB: unread } as unknown as Env, "DB");
    expect(residence("org_any")).toBe("here");
  });
});
