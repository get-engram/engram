import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import {
  appendMessages,
  createConversationDedup,
  deleteConversation,
  getConversation,
  getOrCreateDefaultConversation,
} from "../services/conversation.js";
import {
  orgDatabaseArgs,
  orgDatabases,
  OrgDatabaseMissingError,
  OrgMovingError,
} from "../services/shards.js";
import { applyAllMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * engram#394 step 1: an organization the catalog places in a shard is read
 * and written there, against two real SQLite databases (Miniflare), while
 * its account counter stays in the main database. Nothing in production
 * binds a shard yet; this is what binding one will rely on.
 */
describe("per-organization routing (engram#394), against real SQLite", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;
  let content: R2Bucket;
  let chunks: R2Bucket;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "org-routing-main", SHARD_A: "org-routing-shard" },
      r2Buckets: { CHUNKS: "org-routing-chunks", CONTENT: "org-routing-content" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    content = (await mf.getR2Bucket("CONTENT")) as unknown as R2Bucket;
    await applyAllMigrations(main);
    await applyAllMigrations(shard);
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  function makeEnv(): Env {
    return {
      DB: main,
      SHARD_A: shard,
      CHUNKS: chunks,
      CONTENT: content,
      AI: {
        async run(_model: string, input: { text: string[] }) {
          return { data: input.text.map(() => Array(768).fill(0.01)) };
        },
      },
      VECTORIZE: {
        async upsert() {
          return { mutationId: "m" };
        },
        async deleteByIds() {
          return { mutationId: "m" };
        },
        async query() {
          return { matches: [], count: 0 };
        },
        async getByIds() {
          return [];
        },
      },
    } as unknown as Env;
  }

  /**
   * An organization, placed by the catalog. The shard holds its row too:
   * until step 4 drops them, the shard's schema keeps the foreign keys to
   * organizations.
   */
  async function org(id: string, place?: { binding: string; state?: string }): Promise<void> {
    for (const db of [main, shard]) {
      await db.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(id, id).run();
    }
    if (place) {
      await main
        .prepare("INSERT INTO org_databases (organization_id, binding, state) VALUES (?, ?, ?)")
        .bind(id, place.binding, place.state ?? "live")
        .run();
    }
  }

  const count = async (db: D1Database, sql: string, ...args: unknown[]) =>
    ((await db.prepare(sql).bind(...args).first<{ n: number }>())?.n ?? 0);
  const conversationCount = (db: D1Database, orgId: string) =>
    count(db, "SELECT conversation_count AS n FROM organizations WHERE id = ?", orgId);

  const said = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `routing message ${i + 1} about the tide tables at the harbour`,
    }));

  it("writes and reads a split-out organization's conversation in its shard, counting it in the main database", async () => {
    const env = makeEnv();
    await org("org_split", { binding: "SHARD_A" });

    const where = await orgDatabases(env, "org_split");
    const created = await createConversationDedup(
      where.data, "org_split", "split", undefined, ["t"], {}, undefined, where.main,
    );
    await appendMessages(env, "org_split", created.id, said(6));

    expect(await count(shard, "SELECT COUNT(*) AS n FROM conversations WHERE id = ?", created.id)).toBe(1);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", created.id)).toBe(6);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM conversation_chunks WHERE conversation_id = ?", created.id))
      .toBeGreaterThan(0);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM conversation_tags WHERE conversation_id = ?", created.id))
      .toBe(1);
    // Nothing of it in the main database but the counter.
    for (const table of ["conversations", "messages", "conversation_chunks", "conversation_tags"]) {
      expect(await count(main, `SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ?`, "org_split")).toBe(0);
    }
    expect(await conversationCount(main, "org_split")).toBe(1);
    expect(await conversationCount(shard, "org_split")).toBe(0);

    const read = await getConversation(env, "org_split", created.id, 50, 0);
    expect(read?.messages.map((m) => m.content)).toEqual(said(6).map((m) => m.content));

    expect(await deleteConversation(env, "org_split", created.id)).toBe(true);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM conversations WHERE id = ?", created.id)).toBe(0);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", created.id)).toBe(0);
    expect(await conversationCount(main, "org_split")).toBe(0);
  });

  it("finds or creates a split-out organization's default memory in its shard", async () => {
    const env = makeEnv();
    await org("org_split_default", { binding: "SHARD_A" });
    const id = await getOrCreateDefaultConversation(...(await orgDatabaseArgs(env, "org_split_default")));
    expect(await getOrCreateDefaultConversation(...(await orgDatabaseArgs(env, "org_split_default")))).toBe(id);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM conversations WHERE organization_id = ?", "org_split_default"))
      .toBe(1);
    expect(await conversationCount(main, "org_split_default")).toBe(1);
  });

  it("keeps an organization the catalog does not name in the main database", async () => {
    const env = makeEnv();
    await org("org_stays");
    const where = await orgDatabases(env, "org_stays");
    expect(where.data).toBe(main);
    const created = await createConversationDedup(where.data, "org_stays", "stays", undefined, [], {}, undefined, where.main);
    await appendMessages(env, "org_stays", created.id, said(2));
    expect(await count(main, "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", created.id)).toBe(2);
    expect(await count(shard, "SELECT COUNT(*) AS n FROM messages WHERE organization_id = ?", "org_stays")).toBe(0);
    expect(await conversationCount(main, "org_stays")).toBe(1);
  });

  it("writes nothing for an organization being moved, and says to retry", async () => {
    const env = makeEnv();
    await org("org_moving");
    const created = await createConversationDedup(main, "org_moving", "moving", undefined, [], {});
    await main
      .prepare("INSERT INTO org_databases (organization_id, binding, state) VALUES (?, 'DB', 'moving')")
      .bind("org_moving")
      .run();
    await expect(appendMessages(env, "org_moving", created.id, said(2))).rejects.toBeInstanceOf(OrgMovingError);
    expect(await count(main, "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", created.id)).toBe(0);
  });

  it("refuses to read an organization placed in a database this worker does not bind, rather than report it empty", async () => {
    const env = makeEnv();
    await org("org_elsewhere", { binding: "SHARD_B" });
    await expect(getConversation(env, "org_elsewhere", "conv_any", 10, 0)).rejects.toBeInstanceOf(
      OrgDatabaseMissingError,
    );
  });
});
