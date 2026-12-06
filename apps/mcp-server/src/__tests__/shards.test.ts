import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  allDatabases,
  dbFor,
  orgDatabases,
  OrgDatabaseMissingError,
  OrgMovingError,
  SHARD_BINDING,
} from "../services/shards.js";
import { resilient } from "../index.js";
import type { Env } from "../types.js";

/** engram#394: where an organization's data can live. */
describe("shards (engram#394)", () => {
  const main = { name: "main" } as unknown as D1Database;
  const a = { name: "a" } as unknown as D1Database;
  const b = { name: "b" } as unknown as D1Database;

  it("is the main database alone when no shard is bound", () => {
    expect(allDatabases({ DB: main, CONTENT: {} } as unknown as Env)).toEqual([main]);
  });

  it("lists the main database first, then every SHARD_ binding in name order", () => {
    const env = { SHARD_B: b, DB: main, SHARD_A: a, SHARDS: {}, MY_SHARD_X: {}, shard_c: {} } as unknown as Env;
    expect(allDatabases(env)).toEqual([main, a, b]);
  });

  it("names a shard only by the SHARD_ prefix", () => {
    expect(["SHARD_A", "SHARD_BIG_1"].every((n) => SHARD_BINDING.test(n))).toBe(true);
    expect(["SHARD_", "SHARDS", "shard_a", "DB", "X_SHARD_A"].some((n) => SHARD_BINDING.test(n))).toBe(false);
  });

  it("binds no shard until every per-organization query is routed to its own database", () => {
    // Lifting this is the step that lets data live outside DB. Before it,
    // queries that read only DB would treat a moved organization as empty
    // (and the purge would delete its account row with its data elsewhere).
    const toml = readFileSync(fileURLToPath(new URL("../../wrangler.toml", import.meta.url)), "utf8");
    const bindings = [...toml.matchAll(/^\s*binding\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
    expect(bindings).toContain("DB");
    expect(bindings.filter((n) => SHARD_BINDING.test(n))).toEqual([]);
  });
});

/** engram#394 step 1: which database one organization's data is in. */
describe("orgDatabases (engram#394)", () => {
  /** A main database whose catalog holds `rows`, counting its queries. */
  function catalog(rows: Record<string, { binding: string; state: string }>) {
    const asked: string[] = [];
    const db = {
      prepare(sql: string) {
        asked.push(sql);
        return {
          bind(id: string) {
            return { first: async () => rows[id] ?? null };
          },
        };
      },
    } as unknown as D1Database;
    return { db, asked };
  }
  const shardA = { name: "a" } as unknown as D1Database;

  it("is the main database, read from nothing, while no shard is bound", async () => {
    const { db, asked } = catalog({ org_x: { binding: "SHARD_A", state: "live" } });
    const env = { DB: db } as unknown as Env;
    expect(await orgDatabases(env, "org_x")).toEqual({ data: db, main: db });
    expect(await dbFor(env, "org_x")).toBe(db);
    expect(asked).toEqual([]);
  });

  it("is the main database for an organization the catalog does not name, or names as DB", async () => {
    const { db } = catalog({ org_db: { binding: "DB", state: "live" } });
    const env = { DB: db, SHARD_A: shardA } as unknown as Env;
    expect(await orgDatabases(env, "org_new")).toEqual({ data: db, main: db });
    expect(await orgDatabases(env, "org_db")).toEqual({ data: db, main: db });
  });

  it("is the shard the catalog names, with the counters still in the main database", async () => {
    const { db } = catalog({ org_big: { binding: "SHARD_A", state: "live" } });
    const env = { DB: db, SHARD_A: shardA } as unknown as Env;
    expect(await orgDatabases(env, "org_big")).toEqual({ data: shardA, main: db });
    expect(await dbFor(env, "org_big")).toBe(shardA);
  });

  it("refuses, never falls back, when the catalog names a database this worker does not bind", async () => {
    // Falling back to DB would answer a moved organization with "nothing
    // here": an empty search, a 404, a purge that deletes nothing.
    const { db } = catalog({ org_big: { binding: "SHARD_B", state: "live" } });
    const env = { DB: db, SHARD_A: shardA } as unknown as Env;
    await expect(orgDatabases(env, "org_big")).rejects.toBeInstanceOf(OrgDatabaseMissingError);
  });

  it("pauses an organization that is being moved", async () => {
    const { db } = catalog({ org_big: { binding: "DB", state: "moving" } });
    const env = { DB: db, SHARD_A: shardA } as unknown as Env;
    const err = await orgDatabases(env, "org_big").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrgMovingError);
    expect((err as OrgMovingError).status).toBe(503);
  });

  it("gives every shard the main database's retry layer", () => {
    const env = { DB: shardA, SHARD_A: shardA, CONTENT: {} };
    const wrapped = resilient(env) as typeof env;
    expect(wrapped.DB).not.toBe(shardA);
    expect(wrapped.SHARD_A).not.toBe(shardA);
    expect(wrapped.CONTENT).toBe(env.CONTENT);
  });
});
