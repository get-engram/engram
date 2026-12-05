import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { allDatabases, SHARD_BINDING } from "../services/shards.js";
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
