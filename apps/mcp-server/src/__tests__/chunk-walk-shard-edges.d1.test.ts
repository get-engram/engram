import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { Miniflare } from "miniflare";
import { ChunkMoverDO, type ChunkMoverState } from "../services/chunk-mover-do.js";
import { runChunkClearBatch, runChunkMoverBatch } from "../services/chunk-mover.js";
import { CHUNK_R2_ENCODING, chunkObjectKey } from "../services/chunk-store.js";
import { residenceIn } from "../services/shards.js";
import type { Env } from "../types.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";

/**
 * The parts of stepping over moved accounts (engram#864) that one short page
 * of a clear does not show: full pages, the other modes, one-account runs, a
 * move that finishes while a page is read, and a shard's own nightly clear.
 */
describe("walking past moved accounts, page by page", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;
  let chunks: R2Bucket;
  let env: Env;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "walk-edges-main", SHARD_A: "walk-edges-shard" },
      r2Buckets: { CHUNKS: "walk-edges-chunks" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    await applyAllMigrations(main);
    await applyShardMigrations(shard);
    env = { DB: main, SHARD_A: shard, CHUNKS: chunks } as unknown as Env;
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    for (const db of [main, shard]) {
      await db.batch([db.prepare("DELETE FROM conversation_chunks"), db.prepare("DELETE FROM conversations")]);
    }
    await main.batch([main.prepare("DELETE FROM org_databases"), main.prepare("DELETE FROM organizations")]);
    const left = (await chunks.list()).objects.map((o) => o.key);
    if (left.length > 0) await chunks.delete(left);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const onShard = () => ({ binding: "SHARD_A", db: shard });
  const textOf = (id: string) => `text of ${id}`;

  async function organization(id: string) {
    await main.prepare("INSERT OR IGNORE INTO organizations (id, name) VALUES (?, ?)").bind(id, id).run();
  }

  async function home(id: string, at: { binding: string; movingTo?: string; movedFrom?: string; state?: string }) {
    await organization(id);
    await main
      .prepare(
        `INSERT OR REPLACE INTO org_databases (organization_id, binding, state, moving_to, moved_from)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(id, at.binding, at.state ?? "live", at.movingTo ?? null, at.movedFrom ?? null)
      .run();
  }

  /** Rows in rowid order; `object` is the text in R2, null for none. */
  async function seed(
    db: D1Database,
    rows: Array<{ id: string; org: string; cleared?: boolean; hoursOld?: number; object?: string | null }>,
  ) {
    for (const r of rows) {
      const conversation = `conv_${r.org}`;
      await organization(r.org);
      await db
        .prepare("INSERT OR IGNORE INTO conversations (id, organization_id) VALUES (?, ?)")
        .bind(conversation, r.org)
        .run();
      await db
        .prepare(
          `INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, chunk_encoding,
                                            start_sequence, end_sequence, vectorize_id, created_at)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?, datetime('now', ?))`,
        )
        .bind(
          r.id,
          conversation,
          r.org,
          r.cleared ? "" : textOf(r.id),
          r.cleared ? CHUNK_R2_ENCODING : null,
          `vec_${r.id}`,
          `-${r.hoursOld ?? 72} hours`,
        )
        .run();
      const object = r.object === undefined ? textOf(r.id) : r.object;
      if (object !== null) await chunks.put(chunkObjectKey(conversation, r.id), object);
    }
  }

  const objectText = async (org: string, id: string) =>
    (await (await chunks.get(chunkObjectKey(`conv_${org}`, id)))?.text()) ?? null;
  const rowidOf = async (db: D1Database, id: string) =>
    (await db.prepare("SELECT rowid AS r FROM conversation_chunks WHERE id = ?").bind(id).first<{ r: number }>())!.r;

  function walker() {
    const store = new Map<string, unknown>();
    let alarm: number | null = null;
    const state = {
      storage: {
        get: async (k: string) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k: string, v: unknown) => void store.set(k, structuredClone(v)),
        setAlarm: async (t: number) => void (alarm = t),
        deleteAlarm: async () => void (alarm = null),
        getAlarm: async () => alarm,
      },
    } as unknown as DurableObjectState;
    const mover = new ChunkMoverDO(state, env);
    const post = async (path: string, body?: unknown) => {
      const res = await mover.fetch(
        new Request(`https://do${path}?db=SHARD_A`, {
          method: "POST",
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      );
      return (await res.json()) as Record<string, unknown>;
    };
    const finish = async () => {
      for (let i = 0; alarm !== null; i++) {
        if (i > 100) throw new Error("the run does not end");
        alarm = null;
        await mover.alarm();
      }
    };
    return { post, finish, saved: () => store.get("s") as ChunkMoverState };
  }

  it("full pages of moved rows neither end the walk nor hold it in place", async () => {
    await home("org_moved", { binding: "SHARD_A", movedFrom: "DB" });
    await seed(main, [
      ...Array.from({ length: 5 }, (_, i) => ({ id: `chk_moved_${i}`, org: "org_moved", object: null })),
      { id: "chk_live", org: "org_here", object: null },
    ]);
    const upto = await rowidOf(main, "chk_live");
    for (const step of ["copy", "verify", "clear"] as const) {
      const sum = { scanned: 0, elsewhere: 0, copied: 0, ok: 0, cleared: 0 };
      let after = 0;
      for (let pages = 1; ; pages++) {
        const page =
          step === "clear"
            ? await runChunkClearBatch(env, { after, upto, limit: 2 })
            : await runChunkMoverBatch(env, { mode: step, after, limit: 2 });
        for (const k of Object.keys(sum) as Array<keyof typeof sum>) sum[k] += page[k];
        after = page.nextAfter;
        if (page.done) break;
        if (pages > 10) throw new Error(`${step} never ends`);
      }
      const did = { copy: "copied", verify: "ok", clear: "cleared" }[step];
      expect(sum, step).toMatchObject({ scanned: 6, elsewhere: 5, [did]: 1 });
    }
  });

  it("a copy or a repair writes nothing for rows a move is still copying in", async () => {
    await home("org_moving", { binding: "DB", movingTo: "SHARD_A" });
    await seed(shard, [
      { id: "chk_edited", org: "org_moving", object: "text after the edit" },
      { id: "chk_deleted", org: "org_moving", object: null },
    ]);
    for (const run of [{ mode: "copy" }, { mode: "verify", repair: true }] as const) {
      const page = await runChunkMoverBatch(env, { ...run, after: 0, on: onShard() });
      expect(page).toMatchObject({ scanned: 2, elsewhere: 2 });
      expect(await objectText("org_moving", "chk_edited")).toBe("text after the edit");
      expect(await objectText("org_moving", "chk_deleted")).toBeNull();
    }
  });

  it("a plain verify and a run over one account step over an old copy too", async () => {
    await home("org_moved", { binding: "SHARD_A", movedFrom: "DB" });
    await seed(main, [
      { id: "chk_a", org: "org_moved", object: null },
      { id: "chk_b", org: "org_moved", cleared: true, object: null },
    ]);
    expect(await runChunkMoverBatch(env, { mode: "verify", after: 0 })).toMatchObject({
      elsewhere: 2,
      missing: 0,
      lost: 0,
      problems: [],
    });
    const one = { after: 0, org: "org_moved" };
    expect(await runChunkMoverBatch(env, { mode: "copy", ...one })).toMatchObject({ elsewhere: 2, copied: 0 });
    expect(await runChunkClearBatch(env, { upto: 100, ...one })).toMatchObject({ elsewhere: 2, lost: 0, missing: 0 });
  });

  it("starts the next nightly clear below the lowest row left, whether too new or still arriving", async () => {
    await home("org_moved", { binding: "SHARD_A", movedFrom: "DB" });
    await home("org_moving", { binding: "DB", movingTo: "SHARD_A" });
    await seed(shard, [
      { id: "chk_new", org: "org_moved", hoursOld: 1 },
      { id: "chk_arriving", org: "org_moving" },
      { id: "chk_newer", org: "org_moved", hoursOld: 1 },
    ]);
    const first = await rowidOf(shard, "chk_new");
    const clear = (after: number) => runChunkClearBatch(env, { after, upto: 100, on: onShard() });
    expect((await clear(0)).firstYoung).toBe(first);
    expect((await clear(first)).firstYoung).toBe(await rowidOf(shard, "chk_arriving"));
  });

  it("a move that finishes while a page is being read counts as finished", async () => {
    await seed(main, [
      { id: "chk_x", org: "org_moving", cleared: true, object: null },
      { id: "chk_y", org: "org_moving", object: null },
    ]);
    // Answers the page read, and only then lets the move finish.
    const movingDuringPage = () => {
      let pageRead = false;
      const db = new Proxy(main, {
        get(target, p) {
          const v = Reflect.get(target, p);
          if (p !== "prepare") return typeof v === "function" ? v.bind(target) : v;
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (pageRead || !sql.includes("FROM conversation_chunks")) return stmt;
            return {
              bind: (...binds: unknown[]) => ({
                all: async () => {
                  const page = await stmt.bind(...binds).all();
                  pageRead = true;
                  await home("org_moving", { binding: "SHARD_A", movedFrom: "DB" });
                  return page;
                },
              }),
            };
          };
        },
      });
      return { ...env, DB: db } as unknown as Env;
    };
    await home("org_moving", { binding: "DB", movingTo: "SHARD_A" });
    expect(await runChunkClearBatch(movingDuringPage(), { after: 0, upto: 100 })).toMatchObject({ elsewhere: 2, lost: 0 });
    await home("org_moving", { binding: "DB", movingTo: "SHARD_A" });
    expect(await runChunkMoverBatch(movingDuringPage(), { mode: "copy", after: 0 })).toMatchObject({
      elsewhere: 2,
      copied: 0,
      lost: 0,
    });
  });

  it("an account is on the way only where it is going, and while paused where it was too", async () => {
    const two = { ...env, SHARD_B: shard } as unknown as Env;
    for (const [state, source] of [["live", "here"], ["moving", "moving"]] as const) {
      await home("org_moving", { binding: "DB", movingTo: "SHARD_B", state });
      expect((await residenceIn(two, "DB"))("org_moving"), state).toBe(source);
      expect((await residenceIn(two, "SHARD_B"))("org_moving"), state).toBe("moving");
      expect((await residenceIn(two, "SHARD_A"))("org_moving"), state).toBe("left");
    }
  });

  it("a page that cannot read where accounts live fails and changes nothing", async () => {
    await home("org_moved", { binding: "SHARD_A", movedFrom: "DB" });
    await seed(main, [
      { id: "chk_old_copy", org: "org_moved", object: null },
      { id: "chk_live", org: "org_here" },
    ]);
    const db = new Proxy(main, {
      get(target, p) {
        const v = Reflect.get(target, p);
        if (p !== "prepare") return typeof v === "function" ? v.bind(target) : v;
        return (sql: string) =>
          sql.includes("org_databases")
            ? { all: async () => Promise.reject(new Error("catalog unavailable")) }
            : target.prepare(sql);
      },
    });
    const broken = { ...env, DB: db } as unknown as Env;
    await expect(runChunkMoverBatch(broken, { mode: "copy", after: 0 })).rejects.toThrow("catalog unavailable");
    await expect(runChunkClearBatch(broken, { after: 0, upto: 100 })).rejects.toThrow("catalog unavailable");
    expect(await objectText("org_moved", "chk_old_copy")).toBeNull();
    const cleared = await main.prepare("SELECT COUNT(*) AS n FROM conversation_chunks WHERE chunk_text = ''").first();
    expect(cleared).toEqual({ n: 0 });
  });

  it("a shard's nightly clear starts neither over a run that is going nor after lost text", async () => {
    await home("org_moved", { binding: "SHARD_A", movedFrom: "DB" });
    await seed(shard, [{ id: "chk_a", org: "org_moved", cleared: true, object: null }]);
    const w = walker();
    const { runId } = await w.post("/start", { mode: "clear", maxClears: 10 });
    expect(await w.post("/daily")).toEqual({ started: false, reason: "a run is active" });
    expect(w.saved().runId).toBe(runId);
    await w.finish();
    expect(await w.post("/daily")).toEqual({
      started: false,
      reason: expect.stringMatching(/^the last clear stopped: lost/),
    });
  });

  it("a shard's walker copies and clears that shard's rows, not the main database's", async () => {
    await home("org_moved", { binding: "SHARD_A", movedFrom: "DB" });
    await seed(main, [{ id: "chk_main", org: "org_here", object: null }]);
    await seed(shard, [{ id: "chk_shard", org: "org_moved", object: null }]);
    const w = walker();
    await w.post("/start", { mode: "copy" });
    await w.finish();
    expect(w.saved()).toMatchObject({ scanned: 1, copied: 1, elsewhere: 0 });
    expect(await objectText("org_moved", "chk_shard")).toBe(textOf("chk_shard"));
    expect(await objectText("org_here", "chk_main")).toBeNull();
    await w.post("/start", { mode: "clear", maxClears: 10 });
    await w.finish();
    expect(w.saved()).toMatchObject({ scanned: 1, cleared: 1, elsewhere: 0 });
  });
});
