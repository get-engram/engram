import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { admin } from "../routes/admin.js";
import { startNightlyChunkClears } from "../cron/chunk-clear.js";
import type { Env } from "../types.js";

/**
 * engram#394: each database has its own chunk walker (ChunkMoverDO), named
 * by chunkMoverName, because rowids mean nothing across databases. The
 * admin routes reach the one ?db= names, and the nightly clear asks every
 * one in turn. The walker itself is tested in chunk-mover-do.test.ts.
 */

/** A CHUNK_MOVER namespace that records which instance was asked for what. */
function namespace(answer: (name: string, url: string) => Response | Promise<Response>) {
  const asked: Array<{ name: string; url: string; method: string }> = [];
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        asked.push({ name: id.name, url, method: init?.method ?? "GET" });
        return answer(id.name, url);
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, asked };
}

const db = {} as D1Database;

describe("chunk walker routing (engram#394)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("the admin routes reach the main database's walker by its old name, and a shard's by its own", async () => {
    const { ns, asked } = namespace(() => Response.json({ ok: true }));
    const env = { DB: db, SHARD_A: db, CHUNK_MOVER: ns } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);

    expect((await app.request("/admin/chunk-mover/status", {}, env)).status).toBe(200);
    expect((await app.request("/admin/chunk-mover/status?db=SHARD_A", {}, env)).status).toBe(200);
    await app.request("/admin/chunk-mover/start?db=SHARD_A", { method: "POST", body: '{"mode":"copy"}' }, env);
    await app.request("/admin/chunk-mover/stop?db=DB", { method: "POST" }, env);
    expect(asked).toEqual([
      { name: "chunk-mover", url: "https://do/status?db=DB", method: "GET" },
      { name: "chunk-mover:SHARD_A", url: "https://do/status?db=SHARD_A", method: "GET" },
      { name: "chunk-mover:SHARD_A", url: "https://do/start?db=SHARD_A", method: "POST" },
      { name: "chunk-mover", url: "https://do/stop?db=DB", method: "POST" },
    ]);
  });

  it("the admin routes refuse a database the worker does not bind, and ask no walker", async () => {
    const { ns, asked } = namespace(() => Response.json({}));
    const env = { DB: db, CHUNK_MOVER: ns } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>().route("/admin", admin);
    for (const q of ["SHARD_A", "CHUNKS", "shard_a"]) {
      expect((await app.request(`/admin/chunk-mover/status?db=${q}`, {}, env)).status).toBe(400);
    }
    expect(asked).toEqual([]);
  });

  it("with no shard bound, the nightly clear asks the main database's walker only, as before", async () => {
    const { ns, asked } = namespace(() => Response.json({ started: true, cur: 10, upto: 20 }));
    expect(await startNightlyChunkClears({ DB: db, CHUNK_MOVER: ns } as unknown as Env)).toBe(1);
    expect(asked).toEqual([{ name: "chunk-mover", url: "https://do/daily?db=DB", method: "POST" }]);
  });

  it("the nightly clear asks every database's walker; one that fails holds back none of the others, then fails the job", async () => {
    const { ns, asked } = namespace((name) => {
      if (name === "chunk-mover:SHARD_A") return Response.json({ error: "boom" }, { status: 503 });
      if (name === "chunk-mover:SHARD_B") return Response.json({ started: false, reason: "a run is active" });
      return Response.json({ started: true, cur: 1, upto: 2 });
    });
    const env = { DB: db, SHARD_B: db, SHARD_A: db, CHUNK_MOVER: ns } as unknown as Env;
    await expect(startNightlyChunkClears(env)).rejects.toThrow(/SHARD_A/);
    expect(asked.map((a) => a.name)).toEqual(["chunk-mover", "chunk-mover:SHARD_A", "chunk-mover:SHARD_B"]);
  });
});
