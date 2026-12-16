import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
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

  it("binds the shards it means to, each with the shard schema", () => {
    // Before engram#394 this was a tripwire: no shard until every
    // per-organization query was routed. The test below now guards that.
    const toml = readFileSync(fileURLToPath(new URL("../../wrangler.toml", import.meta.url)), "utf8");
    const blocks = toml.split("[[d1_databases]]").slice(1);
    const shards = blocks
      .map((b) => ({
        binding: /^\s*binding\s*=\s*"([^"]+)"/m.exec(b)?.[1] ?? "",
        dir: /^\s*migrations_dir\s*=\s*"([^"]+)"/m.exec(b)?.[1] ?? "",
      }))
      .filter((d) => SHARD_BINDING.test(d.binding));
    expect(shards.map((d) => d.binding)).toEqual(["SHARD_A", "SHARD_B"]);
    for (const d of shards) expect(d.dir).toBe("../../packages/db/shard-migrations");
  });

  it("calls no per-organization query on the main database, except where that is the point", () => {
    // A helper whose SQL reads or writes a table that moves with an account
    // must get the account's database (dbFor), not env.DB: given env.DB, a
    // moved account looks empty. The list of such calls that are right:
    const allowed = new Set([
      // Counters live in the main database; the rows are counted in `data`.
      "routes/admin.ts reconcileOrgCounters",
      "routes/merge-orgs.ts reconcileOrgCounters",
      // The account row itself, after its data is gone.
      "cron/purge-deleted.ts deleteOrganizationById",
      // One mover per database: its env.DB is that database (resilient()).
      "services/chunk-mover.ts getChunkCopyPage",
      "services/chunk-mover.ts getChunkClearPage",
      "services/chunk-mover.ts clearChunkTexts",
      "services/chunk-mover.ts getChunkTextsByIds",
      "services/chunk-mover.ts restoreChunkTexts",
    ]);
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const moved = /\b(FROM|JOIN|UPDATE|INTO)\s+(conversations|messages|conversation_chunks|conversation_tags|message_revisions|secrets_vault|reindex_kept|import_cursor)\b/;
    const helpers = new Set<string>();
    for (const f of walk(join(root, "packages/db/src"))) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/export (?:async )?function (\w+)\s*\(([\s\S]*?)\n\}/g)) {
        if (moved.test(m[0])) helpers.add(m[1]);
      }
    }
    expect(helpers.size).toBeGreaterThan(20);

    const srcRoot = join(root, "apps/mcp-server/src");
    const found: string[] = [];
    for (const f of walk(srcRoot)) {
      if (f.includes("__tests__")) continue;
      const src = readFileSync(f, "utf8");
      const names = new Map([...helpers].map((h) => [h, h]));
      for (const m of src.matchAll(/\b(\w+)\s+as\s+(\w+)/g)) if (helpers.has(m[1])) names.set(m[2], m[1]);
      for (const [alias, helper] of names) {
        if (new RegExp(`\\b${alias}\\(\\s*(?:c\\.|this\\.)?env\\.DB\\b`).test(src)) {
          found.push(`${relative(srcRoot, f)} ${helper}`);
        }
      }
    }
    expect(found.filter((h) => !allowed.has(h)).sort()).toEqual([]);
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

/** Every .ts file under `dir`. */
function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith(".ts")) yield p;
  }
}
