import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import { runChunkMoverBatch } from "../services/chunk-mover.js";
import { chunkObjectKey } from "../services/chunk-store.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * engram#394: a chunk walk given a shard reads that shard's rows by that
 * shard's rowids, and leaves the main database's alone. Against real
 * SQLite and R2 (Miniflare).
 */
describe("chunk walk on a shard (engram#394), against real SQLite and R2", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;
  let chunks: R2Bucket;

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
    await main.prepare("INSERT INTO organizations (id, name) VALUES ('org_main', 'm'), ('org_moved', 'x')").run();
    for (const [db, org, conv] of [
      [main, "org_main", "conv_main"],
      [shard, "org_moved", "conv_moved"],
    ] as const) {
      await db.batch([
        db.prepare("INSERT INTO conversations (id, organization_id) VALUES (?, ?)").bind(conv, org),
        db
          .prepare(
            `INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id)
             VALUES (?, ?, ?, ?, 1, 1, ?)`,
          )
          .bind(`chk_${conv}`, conv, org, `text of ${conv}`, `vec_${conv}`),
      ]);
    }
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  it("copies the shard's chunks and none of the main database's", async () => {
    const env = { DB: main, CHUNKS: chunks } as unknown as Env;
    const b = await runChunkMoverBatch(env, { mode: "copy", after: 0, db: shard });
    expect(b.scanned).toBe(1);
    expect(await (await chunks.get(chunkObjectKey("conv_moved", "chk_conv_moved")))?.text()).toBe("text of conv_moved");
    expect(await chunks.head(chunkObjectKey("conv_main", "chk_conv_main"))).toBeNull();

    // Without a database named, the walk is the main database's, as before.
    expect((await runChunkMoverBatch(env, { mode: "copy", after: 0 })).scanned).toBe(1);
    expect(await (await chunks.get(chunkObjectKey("conv_main", "chk_conv_main")))?.text()).toBe("text of conv_main");
  });
});
