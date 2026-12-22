import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import app from "../index.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import { AUDIT_VALUE_JSON_MAX } from "../services/audit.js";
import { KEY_NAME_MAX } from "../services/key-name.js";
import type { Env } from "../types.js";

/**
 * A key's name through the real POST /api/keys, against real SQLite.
 *
 * The route took `body.name || "default"` as it came. A name of
 * `[0, 0, …]` was stored as a BLOB in api_keys, and the audit row noted the
 * whole array: about 2 MB each from one request. Every principal that can
 * mint a key could do it, an anonymous signup's own key included.
 */
const WORKER = "https://mcp.example.test";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const OWNER_KEY = `engram_sk_live_${"o".repeat(32)}`;

describe("an API key's name, through POST /api/keys against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "key-name" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    await db.batch(["audit_log", "api_keys", "organizations"].map((t) => db.prepare(`DELETE FROM ${t}`)));
    await db
      .prepare("INSERT INTO organizations (id, name, email, tier) VALUES ('org_one', 'One', 'owner@example.test', 'pro')")
      .run();
    await db
      .prepare(
        "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes) VALUES ('key_owner', 'org_one', ?, ?, 'Default', 'read,write,search,delete')",
      )
      .bind(await hashApiKey(OWNER_KEY), OWNER_KEY.slice(0, 20))
      .run();
  });

  async function mint(body: unknown) {
    const res = await app.fetch(
      new Request(`${WORKER}/api/keys`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OWNER_KEY}` },
        body: JSON.stringify(body),
      }),
      createMockEnv(db) as unknown as Env,
      ctx,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  const minted = async () =>
    (
      await db
        .prepare("SELECT name, typeof(name) AS kind FROM api_keys WHERE id != 'key_owner' ORDER BY rowid")
        .all<{ name: string; kind: string }>()
    ).results;
  const created = async () =>
    (
      await db
        .prepare(
          "SELECT resource_id, metadata, length(metadata) AS size FROM audit_log WHERE action = 'key.create' ORDER BY rowid",
        )
        .all<{ resource_id: string; metadata: string; size: number }>()
    ).results;

  it("refuses a name that isn't a string, before anything is written", async () => {
    for (const name of [new Array(950_000).fill(0), { a: 1 }, 42, true]) {
      const res = await mint({ name });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_name");
    }
    expect(await minted()).toEqual([]);
    expect(await created()).toEqual([]);
  });

  it("stores a long name cut to KEY_NAME_MAX, and the audit row notes the same", async () => {
    const res = await mint({ name: "k".repeat(10_000) });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe("k".repeat(KEY_NAME_MAX));
    expect(await minted()).toEqual([{ name: "k".repeat(KEY_NAME_MAX), kind: "text" }]);
    const [row] = await created();
    expect(row.resource_id).toBe(res.body.id);
    expect(JSON.parse(row.metadata).name).toBe("k".repeat(KEY_NAME_MAX));
    expect(row.size).toBeLessThan(AUDIT_VALUE_JSON_MAX);
  });

  it("stores names without control or bidirectional characters, and 'default' when none is left", async () => {
    expect((await mint({ name: "  ad\u202emin\u0000 " })).body.name).toBe("admin");
    expect((await mint({ name: "\u2066\u2069" })).body.name).toBe("default");
    expect((await mint({})).body.name).toBe("default");
    expect((await mint({ name: null })).body.name).toBe("default");
    expect((await minted()).map((r) => r.name)).toEqual(["admin", "default", "default", "default"]);
  });
});
