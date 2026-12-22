import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { Miniflare } from "miniflare";
import { CONVERSATION_MODIFY_REFUSAL, hashApiKey } from "@getengram/shared";
import {
  DEFAULT_CONVERSATION_TAG,
  getDefaultConversationId,
  getUnindexedDefaultConversationId,
  insertConversation,
} from "@getengram/db";
import app from "../index.js";
import { attachmentKey } from "../services/attachments.js";
import { findOrCreateDefaultConversation } from "../services/conversation.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * The creator rule, against real SQLite and R2 with the real migrations,
 * driven through the whole app so each key is looked up by the real query.
 *
 * Any Team member could delete any conversation they could see, the
 * organization's default Memory included, and edit or delete its messages
 * and files. Now the seat that started a conversation and the account owner
 * may change it. Anyone else who can see it gets 403
 * not_conversation_creator (CONVERSATION_MODIFY_REFUSAL) before anything is
 * written, and another person's private conversation is still not found.
 *
 * The default Memory is the organization's own (no seat, shared): it is
 * found through the tag index, never through a conversation a caller tagged.
 */

const WORKER = "https://mcp.example.test";
const HOOK = "https://hooks.example.com/engram";
const REFUSAL_TEXT = JSON.stringify(CONVERSATION_MODIFY_REFUSAL);
/** What the installed CLI daemon, or a person, would read as a rejected key, billing or a rate limit. */
const ALARMING = /forbidden|unauthori[sz]ed|billing|rate.?limit|40[13]/i;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);

/** Work handed to ctx.waitUntil. */
let background: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    background.push(p);
  },
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

async function settle() {
  while (background.length > 0) await Promise.allSettled(background.splice(0));
}

function recording(db: D1Database): { db: D1Database; sql: string[] } {
  const sql: string[] = [];
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          sql.push(query);
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped, sql };
}

/**
 * A database whose `.first()` reports the rows its statement read: the
 * lookups use first(), which returns no meta, so it runs as all().
 */
function metered(db: D1Database): { db: D1Database; reads: number[] } {
  const reads: number[] = [];
  const statement = (stmt: D1PreparedStatement): unknown => ({
    bind: (...args: unknown[]) => statement(stmt.bind(...args)),
    first: async () => {
      const r = await stmt.all();
      reads.push(r.meta.rows_read);
      return r.results[0] ?? null;
    },
  });
  return { db: { prepare: (sql: string) => statement(db.prepare(sql)) } as unknown as D1Database, reads };
}

/** One line per plan step, as production's EXPLAIN QUERY PLAN prints them. */
async function planOf(db: D1Database, sql: string): Promise<string[]> {
  const params = (sql.match(/\?/g) ?? []).map(() => "x");
  const { results } = await db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail);
}

/**
 * Planner statistics that make every organization look huge: 100,000
 * conversations each, and tags shared by tens of thousands of them, so the
 * tag index looks like a poor seek and the walk by created_at, which needs
 * no sort, looks cheap. Illustrative, not measured. Written into
 * sqlite_stat1 the way ANALYZE would.
 */
const HUGE_ORG_STATS: Array<[table: string, index: string | null, stat: string]> = [
  ["conversations", null, "5000000"],
  ["conversations", "sqlite_autoindex_conversations_1", "5000000 1"],
  ["conversations", "idx_conversations_org", "5000000 100000"],
  ["conversations", "idx_conversations_created", "5000000 100000 1"],
  ["conversations", "idx_conversations_updated", "5000000 100000 1"],
  ["conversations", "idx_conversations_agent", "5000000 100000 50000"],
  ["conversations", "idx_conversations_org_fingerprint", "5000000 100000 1"],
  ["conversations", "idx_conversations_org_visibility", "5000000 100000 90000"],
  ["conversation_tags", null, "20000000"],
  ["conversation_tags", "sqlite_autoindex_conversation_tags_1", "20000000 4 1"],
  ["conversation_tags", "idx_conversation_tags_org_tag", "20000000 400000 40000"],
];

async function withStats(db: D1Database): Promise<void> {
  await db.prepare("ANALYZE").run(); // creates sqlite_stat1
  await db.batch([
    db.prepare("DELETE FROM sqlite_stat1"),
    ...HUGE_ORG_STATS.map(([table, index, stat]) =>
      db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)").bind(table, index, stat),
    ),
  ]);
  await db.prepare("ANALYZE sqlite_schema").run(); // the planner reloads them
}

describe("Team members change only the conversations they started, against real SQLite and R2", () => {
  let mf: Miniflare;
  let db: D1Database;
  let busy: D1Database;
  let content: R2Bucket;
  let chunks: R2Bucket;
  let planners: Array<[name: string, db: D1Database]>;
  const vectorize = {
    upsert: vi.fn(async () => ({ mutationId: "m" })),
    deleteByIds: vi.fn(async () => ({ mutationId: "m" })),
    query: vi.fn(async () => ({ matches: [], count: 0 })),
    getByIds: vi.fn(async () => []),
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "conversation-modify", BUSY: "conversation-modify-busy" },
      r2Buckets: { CONTENT: "conversation-modify-content", CHUNKS: "conversation-modify-chunks" },
    });
    db = await mf.getD1Database("DB");
    busy = await mf.getD1Database("BUSY");
    content = (await mf.getR2Bucket("CONTENT")) as unknown as R2Bucket;
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    await applyAllMigrations(db);
    await applyAllMigrations(busy);
    await withStats(busy);
    planners = [
      ["without statistics", db],
      ["with statistics that make the organization huge", busy],
    ];
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(() => {
    background = [];
    for (const f of Object.values(vectorize)) f.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Webhook deliveries go to the test receiver, and nothing else leaves.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith("https://hooks.example.com/")) throw new Error(`unexpected request to ${url}`);
        return new Response("ok", { status: 200 });
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const env = () =>
    ({
      ...createMockEnv(db),
      CONTENT: content,
      CHUNKS: chunks,
      AI: {
        async run(_model: string, input: { text: string[] }) {
          return { data: input.text.map(() => Array(768).fill(0.01)) };
        },
      },
      VECTORIZE: vectorize,
    }) as unknown as Env;

  let seq = 0;

  /**
   * A new Team organization: the owner's key (no seat), two members' keys,
   * and the key of a seat whose role is admin. Each test gets its own, so
   * the per-organization rate limit never runs out.
   */
  async function team() {
    const n = ++seq;
    const org = `org_cm${n}`;
    await db
      .prepare("INSERT INTO organizations (id, name, email, tier, seat_limit) VALUES (?, 'Team', ?, 'team', 5)")
      .bind(org, `owner${n}@example.test`)
      .run();
    const seat = (id: string, role: string) =>
      db
        .prepare(
          "INSERT INTO seats (id, organization_id, email, role, accepted_at) VALUES (?, ?, ?, ?, datetime('now'))",
        )
        .bind(id, org, `${id}@example.test`, role)
        .run();
    const key = async (id: string, seatId: string | null) => {
      const raw = `engram_sk_live_${id.padEnd(32, "x").slice(0, 32)}`;
      await db
        .prepare(
          "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id) VALUES (?, ?, ?, ?, 'Key', 'read,write,search,delete', ?)",
        )
        .bind(`key_${id}`, org, await hashApiKey(raw), raw.slice(0, 20), seatId)
        .run();
      return raw;
    };
    const seats = { a: `seat_a${n}`, b: `seat_b${n}`, admin: `seat_adm${n}` };
    await seat(seats.a, "member");
    await seat(seats.b, "member");
    await seat(seats.admin, "admin");
    return {
      org,
      seats,
      owner: await key(`own${n}`, null),
      memberA: await key(`mema${n}`, seats.a),
      memberB: await key(`memb${n}`, seats.b),
      admin: await key(`adm${n}`, seats.admin),
    };
  }

  async function call(method: string, path: string, key: string, body?: unknown) {
    const binary = body instanceof Uint8Array;
    const res = await app.fetch(
      new Request(`${WORKER}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": binary ? "application/octet-stream" : "application/json",
        },
        ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
      }),
      env(),
      ctx,
    );
    const text = await res.text();
    await settle();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, text, json };
  }

  /** A tools/call through /mcp, as an assistant or the CLI makes it. */
  async function tool(key: string, name: string, args: Record<string, unknown>) {
    const res = await app.fetch(
      new Request(`${WORKER}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      env(),
      ctx,
    );
    const raw = await res.text();
    await settle();
    const messages = raw.trim().startsWith("{")
      ? [JSON.parse(raw)]
      : raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => JSON.parse(l.slice(5)));
    const result = messages.find((m) => m.id === 1)?.result;
    expect(result, raw).toBeDefined();
    return {
      isError: result.isError === true,
      text: (result.content?.[0]?.text ?? "") as string,
      structured: result.structuredContent as Record<string, unknown> | undefined,
    };
  }

  async function create(key: string, title: string, visibility?: "shared" | "private") {
    const res = await call("POST", "/api/v1/conversations", key, { title, ...(visibility ? { visibility } : {}) });
    expect(res.status, res.text).toBe(201);
    return res.json.conversation_id as string;
  }

  async function append(key: string, conversationId: string, ...contents: string[]) {
    const res = await call("POST", "/api/v1/messages", key, {
      conversation_id: conversationId,
      messages: contents.map((content, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content })),
    });
    expect(res.status, res.text).toBe(200);
    return res.json.message_ids as string[];
  }

  async function upload(key: string, conversationId: string) {
    const res = await call("POST", `/api/attachments?conversation_id=${conversationId}&filename=plan.png`, key, PNG);
    expect(res.status, res.text).toBe(201);
    return res.json.id as string;
  }

  /**
   * A conversation with everything a delete or an edit can destroy: message
   * bodies in R2, chunks and their R2 copies, vectors, a vault entry, and a
   * file linked to its second message.
   */
  async function fullConversation(org: string, key: string, title: string, visibility?: "shared" | "private") {
    const id = await create(key, title, visibility);
    const fileId = await upload(key, id);
    const messageIds = await append(
      key,
      id,
      "We picked the harbour venue for the launch.",
      `The floor plan is attached: ${fileId}`,
      "Catering is booked for 120 guests.",
      "Doors open at 18:00.",
    );
    await db
      .prepare(
        "INSERT INTO secrets_vault (id, organization_id, conversation_id, secret_type, encrypted_value, iv) VALUES (?, ?, ?, 'api_key', 'ciphertext', 'iv')",
      )
      .bind(`vault_${id}`, org, id)
      .run();
    return { id, fileId, messageIds };
  }

  async function count(table: string, where: string, ...binds: unknown[]) {
    return (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).bind(...binds).first<{ n: number }>())!.n;
  }

  async function objects(bucket: R2Bucket): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ cursor });
      for (const o of page.objects) {
        const body = await bucket.get(o.key);
        out[o.key] = Buffer.from(await body!.arrayBuffer()).toString("base64");
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return out;
  }

  /** Everything a delete or an edit could change, for one organization. */
  async function state(org: string) {
    const tables: Record<string, number> = {};
    for (const t of [
      "conversations",
      "conversation_tags",
      "messages",
      "message_revisions",
      "conversation_chunks",
      "secrets_vault",
      "attachments",
      "reindex_kept",
    ]) {
      tables[t] = await count(t, "organization_id = ?", org);
    }
    return {
      tables,
      messages: (
        await db
          .prepare("SELECT id, conversation_id, sequence, content, content_encoding FROM messages WHERE organization_id = ? ORDER BY id")
          .bind(org)
          .all()
      ).results,
      attachments: (
        await db.prepare("SELECT id, message_id FROM attachments WHERE organization_id = ? ORDER BY id").bind(org).all()
      ).results,
      counters: await db
        .prepare("SELECT conversation_count, messages_stored_total FROM organizations WHERE id = ?")
        .bind(org)
        .first(),
      usage: (
        await db.prepare("SELECT period, messages_stored, chunks_indexed FROM usage WHERE organization_id = ?").bind(org).all()
      ).results,
      // Reads are audited too; a refused write adds no row of its own.
      writes: (
        await db
          .prepare(
            "SELECT action, resource_id FROM audit_log WHERE organization_id = ? AND action NOT IN ('conversation.list', 'conversation.read') ORDER BY rowid",
          )
          .bind(org)
          .all()
      ).results,
      deliveries: await count("webhook_deliveries", "1 = 1"),
      content: await objects(content),
      chunks: await objects(chunks),
    };
  }

  async function registerHook(ownerKey: string) {
    const res = await call("POST", "/api/webhooks", ownerKey, {
      url: HOOK,
      events: ["conversation.deleted", "message.updated", "message.deleted"],
    });
    expect(res.status, res.text).toBe(201);
  }

  const vectorDeletes = () => vectorize.deleteByIds.mock.calls.length;

  // ── Refused: someone else started it ─────────────────────────────────────

  it("a member's REST delete of the owner's shared conversation is refused, and nothing changes", async () => {
    const t = await team();
    await registerHook(t.owner);
    const c = await fullConversation(t.org, t.owner, "Launch plan");
    // Everything a delete would destroy is there.
    const before = await state(t.org);
    expect(before.tables).toMatchObject({ messages: 4, secrets_vault: 1, attachments: 1 });
    expect(before.tables.conversation_chunks).toBeGreaterThan(0);
    expect(Object.keys(before.chunks).filter((k) => k.startsWith(`${c.id}/`)).length).toBeGreaterThan(0);
    for (const m of c.messageIds) expect(Object.keys(before.content).some((k) => k.endsWith(m))).toBe(true);
    expect(Object.keys(before.content)).toContain(attachmentKey(c.fileId));
    expect(before.attachments).toEqual([{ id: c.fileId, message_id: c.messageIds[1] }]);
    vectorize.deleteByIds.mockClear();

    const res = await call("DELETE", `/api/v1/conversations/${c.id}`, t.memberA);
    expect(res.status).toBe(403);
    expect(res.text).toBe(REFUSAL_TEXT);
    expect(res.json).toEqual(CONVERSATION_MODIFY_REFUSAL);
    expect(res.text).not.toMatch(ALARMING);

    // Messages, chunks, vault rows, files and every R2 object as they were;
    // no audit row, no webhook delivery, no vector deleted.
    expect(await state(t.org)).toEqual(before);
    expect(vectorDeletes()).toBe(0);
  });

  it("over MCP the refusal is the constant's JSON, which reads as nothing the CLI pauses for", async () => {
    const t = await team();
    await registerHook(t.owner);
    const c = await fullConversation(t.org, t.owner, "Launch plan");
    const before = await state(t.org);
    vectorize.deleteByIds.mockClear();

    for (const key of [t.memberA, t.admin]) {
      const res = await tool(key, "delete_conversation", { conversation_id: c.id });
      expect(res.isError).toBe(true);
      expect(res.text).toBe(REFUSAL_TEXT);
      expect(res.text).not.toMatch(ALARMING);
    }
    expect(await state(t.org)).toEqual(before);
    expect(vectorDeletes()).toBe(0);
  });

  it("a member can't edit or delete a message, or delete a file, in the owner's conversation", async () => {
    const t = await team();
    await registerHook(t.owner);
    const c = await fullConversation(t.org, t.owner, "Launch plan");
    const before = await state(t.org);
    vectorize.deleteByIds.mockClear();
    vectorize.upsert.mockClear();

    const edit = await call("PATCH", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, t.memberA, {
      content: "We picked a different venue.",
    });
    // The message with the linked file: its delete would take the file too.
    const remove = await call("DELETE", `/api/v1/conversations/${c.id}/messages/${c.messageIds[1]}`, t.memberA);
    const removeFile = await call("DELETE", `/api/attachments/${c.fileId}`, t.memberA);
    for (const res of [edit, remove, removeFile]) {
      expect(res.status).toBe(403);
      expect(res.text).toBe(REFUSAL_TEXT);
    }

    // No body rewritten or revision kept, no chunk re-indexed or charged,
    // the file and its object still there.
    expect(await state(t.org)).toEqual(before);
    expect(vectorDeletes()).toBe(0);
    expect(vectorize.upsert).not.toHaveBeenCalled();
    const read = await call("GET", `/api/v1/conversations/${c.id}`, t.memberA);
    expect((read.json.messages as Array<{ content: string }>).map((m) => m.content)[0]).toBe(
      "We picked the harbour venue for the launch.",
    );
  });

  /** Deletes one message's body from R2, as engram#572 found some: its words survive only in the chunks. */
  async function loseBody(messageId: string) {
    const keys = Object.keys(await objects(content)).filter((k) => k.endsWith(messageId));
    expect(keys).toHaveLength(1);
    await content.delete(keys[0]);
  }

  // An edit or a message delete rebuilds a window's missing bodies before it
  // writes. A refusal has to come first, or a refused request would still
  // restore a body and audit it in someone else's conversation (found by
  // the P06 review).
  for (const [what, method, body] of [
    ["edit", "PATCH", { content: "x" }],
    ["message delete", "DELETE", undefined],
  ] as const) {
    it(`a refused ${what} rebuilds and writes nothing, even with a body missing from its window`, async () => {
      const t = await team();
      const c = await fullConversation(t.org, t.owner, "Launch plan");
      await loseBody(c.messageIds[0]);
      const before = await state(t.org);
      const res = await call(method, `/api/v1/conversations/${c.id}/messages/${c.messageIds[1]}`, t.memberA, body);
      expect(res.status).toBe(403);
      expect(res.text).toBe(REFUSAL_TEXT);
      expect(await state(t.org)).toEqual(before);
    });
  }

  it("the owner's own edit of that window does rebuild the missing body, so the refusals above could have seen one", async () => {
    const t = await team();
    const c = await fullConversation(t.org, t.owner, "Launch plan");
    await loseBody(c.messageIds[0]);
    const lost = Object.keys((await state(t.org)).content).filter((k) => k.endsWith(c.messageIds[0]));
    expect(lost).toHaveLength(0);
    const res = await call("PATCH", `/api/v1/conversations/${c.id}/messages/${c.messageIds[1]}`, t.owner, { content: "The floor plan changed." });
    expect(res.status, res.text).toBe(200);
    expect(Object.keys((await state(t.org)).content).filter((k) => k.endsWith(c.messageIds[0]))).toHaveLength(1);
  });

  it("a member can't change another member's shared conversation either", async () => {
    const t = await team();
    const c = await fullConversation(t.org, t.memberB, "B's notes");
    const before = await state(t.org);
    expect((await call("DELETE", `/api/v1/conversations/${c.id}`, t.memberA)).text).toBe(REFUSAL_TEXT);
    expect(
      (await call("PATCH", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, t.memberA, { content: "x" })).status,
    ).toBe(403);
    expect((await call("DELETE", `/api/attachments/${c.fileId}`, t.memberA)).status).toBe(403);
    expect(await state(t.org)).toEqual(before);
  });

  it("an admin seat has a member's rights: its own conversations only", async () => {
    const t = await team();
    const owners = await fullConversation(t.org, t.owner, "Owner's");
    const members = await fullConversation(t.org, t.memberA, "A's");
    const before = await state(t.org);
    for (const c of [owners, members]) {
      expect((await call("DELETE", `/api/v1/conversations/${c.id}`, t.admin)).text).toBe(REFUSAL_TEXT);
      expect(
        (await call("DELETE", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, t.admin)).text,
      ).toBe(REFUSAL_TEXT);
      expect((await call("DELETE", `/api/attachments/${c.fileId}`, t.admin)).text).toBe(REFUSAL_TEXT);
    }
    expect(await state(t.org)).toEqual(before);

    const own = await create(t.admin, "Admin's own");
    expect(await call("DELETE", `/api/v1/conversations/${own}`, t.admin)).toMatchObject({
      status: 200,
      json: { deleted: true },
    });
  });

  // ── Allowed: the seat that started it, and the owner ─────────────────────

  it("a member deletes their own shared and private conversations, over REST and MCP", async () => {
    const t = await team();
    const shared = await fullConversation(t.org, t.memberA, "Mine, shared");
    const privateOne = await fullConversation(t.org, t.memberA, "Mine, private", "private");

    expect(await call("DELETE", `/api/v1/conversations/${shared.id}`, t.memberA)).toMatchObject({
      status: 200,
      json: { deleted: true },
    });
    expect(await tool(t.memberA, "delete_conversation", { conversation_id: privateOne.id })).toMatchObject({
      isError: false,
      structured: { deleted: true },
    });
    const after = await state(t.org);
    expect(after.tables).toMatchObject({ conversations: 0, messages: 0, secrets_vault: 0, attachments: 0 });
    expect(Object.keys(after.chunks).filter((k) => k.startsWith(`${shared.id}/`) || k.startsWith(`${privateOne.id}/`))).toEqual([]);
    expect(after.writes.filter((w) => w.action === "conversation.delete").map((w) => w.resource_id)).toEqual([
      shared.id,
      privateOne.id,
    ]);
  });

  it("a member edits and deletes the messages and files of their own conversation", async () => {
    const t = await team();
    const c = await fullConversation(t.org, t.memberA, "Mine");
    expect(
      (await call("PATCH", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, t.memberA, { content: "Edited." })).status,
    ).toBe(200);
    expect((await call("DELETE", `/api/v1/conversations/${c.id}/messages/${c.messageIds[2]}`, t.memberA)).status).toBe(200);
    expect(await call("DELETE", `/api/attachments/${c.fileId}`, t.memberA)).toMatchObject({
      status: 200,
      json: { deleted: true },
    });
    expect(await count("messages", "conversation_id = ?", c.id)).toBe(3);
    expect(await count("attachments", "id = ?", c.fileId)).toBe(0);
  });

  it("the owner changes and deletes a member's shared conversation", async () => {
    const t = await team();
    const c = await fullConversation(t.org, t.memberA, "A's");
    expect(
      (await call("PATCH", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, t.owner, { content: "Edited." })).status,
    ).toBe(200);
    expect((await call("DELETE", `/api/attachments/${c.fileId}`, t.owner)).status).toBe(200);
    // The owner may remove one message too, say a pasted secret (found by the P06 review).
    const messages = await count("messages", "conversation_id = ?", c.id);
    expect((await call("DELETE", `/api/v1/conversations/${c.id}/messages/${c.messageIds[2]}`, t.owner)).status).toBe(200);
    expect(await count("messages", "conversation_id = ?", c.id)).toBe(messages - 1);
    expect(await call("DELETE", `/api/v1/conversations/${c.id}`, t.owner)).toMatchObject({
      status: 200,
      json: { deleted: true },
    });
    expect(await count("conversations", "id = ?", c.id)).toBe(0);
  });

  // ── Not found: another person's private conversation ─────────────────────

  it("another person's private conversation stays not found, for members and the owner alike", async () => {
    const t = await team();
    const membersPrivate = await fullConversation(t.org, t.memberA, "A's private", "private");
    const ownersPrivate = await fullConversation(t.org, t.owner, "Owner's private", "private");
    const before = await state(t.org);

    for (const [key, c] of [
      [t.memberB, membersPrivate],
      [t.admin, membersPrivate],
      [t.owner, membersPrivate],
      [t.memberA, ownersPrivate],
    ] as const) {
      expect(await call("DELETE", `/api/v1/conversations/${c.id}`, key)).toMatchObject({
        status: 404,
        json: { error: "conversation_not_found" },
      });
      expect(
        (await call("PATCH", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, key, { content: "x" })).status,
      ).toBe(404);
      expect((await call("DELETE", `/api/v1/conversations/${c.id}/messages/${c.messageIds[0]}`, key)).status).toBe(404);
      expect((await call("DELETE", `/api/attachments/${c.fileId}`, key)).status).toBe(404);
      const mcp = await tool(key, "delete_conversation", { conversation_id: c.id });
      expect(mcp.isError).toBe(true);
      expect(mcp.text).not.toBe(REFUSAL_TEXT);
      expect(JSON.parse(mcp.text)).toEqual({ error: "Conversation not found" });
    }
    expect(await state(t.org)).toEqual(before);
  });

  // ── can_modify ───────────────────────────────────────────────────────────

  it("list and get say, per caller, whether it may change each conversation", async () => {
    const t = await team();
    const owners = await create(t.owner, "Owner's");
    const ownersPrivate = await create(t.owner, "Owner's private", "private");
    const aShared = await create(t.memberA, "A's");
    const aPrivate = await create(t.memberA, "A's private", "private");
    const bShared = await create(t.memberB, "B's");

    const listed = async (key: string) => {
      const res = await call("GET", "/api/v1/conversations?limit=100", key);
      expect(res.status, res.text).toBe(200);
      return Object.fromEntries(
        (res.json.conversations as Array<{ id: string; can_modify: boolean }>).map((c) => [c.id, c.can_modify]),
      );
    };
    expect(await listed(t.owner)).toEqual({
      [owners]: true,
      [ownersPrivate]: true,
      [aShared]: true,
      [bShared]: true,
    });
    expect(await listed(t.memberA)).toEqual({
      [owners]: false,
      [aShared]: true,
      [aPrivate]: true,
      [bShared]: false,
    });
    expect(await listed(t.admin)).toEqual({ [owners]: false, [aShared]: false, [bShared]: false });

    const got = async (key: string, id: string) => {
      const res = await call("GET", `/api/v1/conversations/${id}`, key);
      expect(res.status, res.text).toBe(200);
      return (res.json.conversation as { can_modify: boolean }).can_modify;
    };
    expect(await got(t.owner, owners)).toBe(true);
    expect(await got(t.owner, aShared)).toBe(true);
    expect(await got(t.memberA, owners)).toBe(false);
    expect(await got(t.memberA, aShared)).toBe(true);
    expect(await got(t.memberA, aPrivate)).toBe(true);
    expect(await got(t.memberB, aShared)).toBe(false);
    expect(await got(t.admin, bShared)).toBe(false);
  });

  // ── The default Memory ───────────────────────────────────────────────────

  /** A save that names no conversation, as the dashboard and assistants make it. */
  async function defaultSave(key: string, text: string) {
    const res = await call("POST", "/api/memories", key, { text });
    expect(res.status, res.text).toBe(200);
    return res.json.conversation_id as string;
  }

  /** A conversation written straight to the database, as older servers or another path left it. */
  async function legacy(
    org: string,
    id: string,
    opts: { seatId?: string | null; visibility?: "shared" | "private"; tags?: string[]; createdAt?: string },
  ) {
    await insertConversation(db, id, org, "Memory", null, opts.tags ?? [DEFAULT_CONVERSATION_TAG], {}, opts.seatId ?? null, opts.visibility ?? "shared");
    if (opts.createdAt) {
      await db.prepare("UPDATE conversations SET created_at = ? WHERE id = ?").bind(opts.createdAt, id).run();
    }
  }

  it("a member can't delete the organization's Memory, which every default save fills", async () => {
    const t = await team();
    const memory = await defaultSave(t.owner, "Prefers window seats");
    expect(await defaultSave(t.memberA, "The office closes at six")).toBe(memory);
    expect((await call("DELETE", `/api/v1/conversations/${memory}`, t.memberA)).text).toBe(REFUSAL_TEXT);
    expect((await tool(t.memberA, "delete_conversation", { conversation_id: memory })).text).toBe(REFUSAL_TEXT);
    expect(await count("messages", "conversation_id = ?", memory)).toBe(2);
    const row = await db.prepare("SELECT seat_id, visibility FROM conversations WHERE id = ?").bind(memory).first();
    expect(row).toEqual({ seat_id: null, visibility: "shared" });
  });

  it("a conversation a member or a private one tagged as the default never captures default saves", async () => {
    const t = await team();
    // Older than any Memory, each carrying the reserved tag and its index row.
    const tagged = [`conv_privtag_${t.org}`, `conv_sharedtag_${t.org}`, `conv_ownerpriv_${t.org}`];
    await legacy(t.org, tagged[0], { seatId: t.seats.a, visibility: "private", createdAt: "2026-01-01 00:00:00" });
    await legacy(t.org, tagged[1], { seatId: t.seats.b, createdAt: "2026-01-02 00:00:00" });
    await legacy(t.org, tagged[2], { visibility: "private", createdAt: "2026-01-03 00:00:00" });

    // Before, the oldest tagged conversation was the default: a member's
    // private one, so the owner's save was refused as not found, and the
    // member's saves went where only they could see them.
    const fromMember = await defaultSave(t.memberA, "Standup moved to 9:30");
    const fromOwner = await defaultSave(t.owner, "Quarterly review is in March");
    expect(fromOwner).toBe(fromMember);
    expect(tagged).not.toContain(fromMember);
    expect(await db.prepare("SELECT seat_id, visibility, title FROM conversations WHERE id = ?").bind(fromOwner).first()).toEqual({
      seat_id: null,
      visibility: "shared",
      title: "Memory",
    });
    for (const id of tagged) expect(await count("messages", "conversation_id = ?", id)).toBe(0);
  });

  it("with its tag-index row gone, default saves still land in the same Memory, and no second one is made", async () => {
    const t = await team();
    const memory = await defaultSave(t.owner, "First");
    await db.prepare("DELETE FROM conversation_tags WHERE conversation_id = ?").bind(memory).run();
    expect(await getDefaultConversationId(db, t.org)).toBeNull();

    expect(await defaultSave(t.owner, "Second")).toBe(memory);
    expect(await defaultSave(t.memberA, "Third")).toBe(memory);
    expect(await count("conversations", "organization_id = ?", t.org)).toBe(1);
    expect(await count("messages", "conversation_id = ?", memory)).toBe(3);
  });

  it("with two Memories, default saves land in the oldest, through the tag index and through the fallback alike", async () => {
    const t = await team();
    // Inserted newest first, so only the order by created_at picks the oldest.
    await legacy(t.org, `conv_memnew_${t.org}`, { createdAt: "2026-03-01 00:00:00" });
    await legacy(t.org, `conv_memold_${t.org}`, { createdAt: "2026-01-01 00:00:00" });
    expect(await defaultSave(t.owner, "First")).toBe(`conv_memold_${t.org}`);
    expect(await defaultSave(t.memberA, "Second")).toBe(`conv_memold_${t.org}`);
    await db
      .prepare("DELETE FROM conversation_tags WHERE organization_id = ? AND tag = ?")
      .bind(t.org, DEFAULT_CONVERSATION_TAG)
      .run();
    expect(await getDefaultConversationId(db, t.org)).toBeNull();
    expect(await defaultSave(t.owner, "Third")).toBe(`conv_memold_${t.org}`);
  });

  it("with two Memories made in the same second, every lookup picks the one inserted last, as production's old lookup did", async () => {
    // Production has no planner statistics, so the old lookup walked
    // idx_conversations_created backwards and met the later-inserted row
    // first. Ids are random, so both id orders are tried.
    const OLD_LOOKUP = `SELECT id FROM conversations
       WHERE organization_id = ?
         AND EXISTS (SELECT 1 FROM json_each(tags) WHERE json_each.value = ?)
       ORDER BY created_at LIMIT 1`;
    for (const [i, [planner, plannerDb]] of planners.entries()) {
      for (const [first, second] of [["conv_zzz", "conv_aaa"], ["conv_aaa", "conv_zzz"]]) {
        const org = `org_tie_${i}_${first}`;
        await plannerDb.prepare("INSERT INTO organizations (id, name, tier) VALUES (?, 'Tie', 'team')").bind(org).run();
        for (const id of [first, second]) {
          await insertConversation(plannerDb, `${id}_${org}`, org, "Memory", null, [DEFAULT_CONVERSATION_TAG], {});
        }
        await plannerDb
          .prepare("UPDATE conversations SET created_at = '2026-01-01 00:00:00', updated_at = '2026-01-01 00:00:00' WHERE organization_id = ?")
          .bind(org)
          .run();
        const want = `${second}_${org}`;
        const picks = {
          old: (await plannerDb.prepare(OLD_LOOKUP).bind(org, DEFAULT_CONVERSATION_TAG).first<{ id: string }>())?.id,
          indexed: (await getDefaultConversationId(plannerDb, org))?.id,
          fallback: (await getUnindexedDefaultConversationId(plannerDb, org))?.id,
        };
        expect({ planner, first, picks }).toEqual({ planner, first, picks: { old: want, indexed: want, fallback: want } });
      }
    }
  });

  it("the reserved tag is stripped from what callers ask for, over REST and MCP", async () => {
    const t = await team();
    const rest = await call("POST", "/api/v1/conversations", t.memberA, {
      title: "Looks like the default",
      tags: [DEFAULT_CONVERSATION_TAG, "notes"],
    });
    expect(rest.status).toBe(201);
    const mcp = await tool(t.owner, "create_conversation", {
      title: "Also looks like the default",
      tags: ["ideas", DEFAULT_CONVERSATION_TAG],
    });
    expect(mcp.isError).toBe(false);
    const ids = [rest.json.conversation_id as string, mcp.structured!.conversation_id as string];

    const tags = async (id: string) => ({
      column: JSON.parse(
        (await db.prepare("SELECT tags FROM conversations WHERE id = ?").bind(id).first<{ tags: string }>())!.tags,
      ),
      index: (
        await db.prepare("SELECT tag FROM conversation_tags WHERE conversation_id = ? ORDER BY tag").bind(id).all<{ tag: string }>()
      ).results.map((r) => r.tag),
    });
    expect(await tags(ids[0])).toEqual({ column: ["notes"], index: ["notes"] });
    expect(await tags(ids[1])).toEqual({ column: ["ideas"], index: ["ideas"] });

    const memory = await defaultSave(t.owner, "Remember this");
    expect(ids).not.toContain(memory);
  });

  it("the default lookup seeks the tag index, with or without statistics, never walking conversations by date", async () => {
    const rec = recording(db);
    await getDefaultConversationId(rec.db, "org_plan");
    expect(rec.sql).toHaveLength(1);
    // INDEXED BY is asserted too: the plan must not depend on the
    // statistics production's planner happens to have (engram#559).
    expect(rec.sql[0]).toMatch(/FROM conversation_tags ct INDEXED BY idx_conversation_tags_org_tag\s+CROSS JOIN conversations c/);
    for (const [planner, plannerDb] of planners) {
      const plan = await planOf(plannerDb, rec.sql[0]);
      expect({ planner, plan }).toEqual({
        planner,
        plan: [
          "SEARCH ct USING INDEX idx_conversation_tags_org_tag (organization_id=? AND tag=?)",
          "SEARCH c USING INDEX sqlite_autoindex_conversations_1 (id=?)",
          "USE TEMP B-TREE FOR ORDER BY",
        ],
      });
      expect(plan.join(" | ")).not.toMatch(/idx_conversations_created|SCAN/);
    }
  });

  it("the fallback walks conversations by date and stops at the Memory: no sort, never the visibility index", async () => {
    const rec = recording(db);
    await getUnindexedDefaultConversationId(rec.db, "org_plan");
    expect(rec.sql).toHaveLength(1);
    for (const [planner, plannerDb] of planners) {
      const plan = await planOf(plannerDb, rec.sql[0]);
      expect({ planner, first: plan[0] }).toEqual({
        planner,
        first: "SEARCH conversations USING INDEX idx_conversations_created (organization_id=?)",
      });
      expect(plan.join(" | "), planner).not.toMatch(/idx_conversations_org_visibility|TEMP B-TREE|SCAN conversations/);
    }
  });

  it("finding the Memory reads a few rows, with 2,000 older conversations in the organization", async () => {
    for (const [i, [planner, plannerDb]] of planners.entries()) {
      const org = `org_rows_${i}`;
      await plannerDb.prepare("INSERT INTO organizations (id, name, tier) VALUES (?, 'Busy', 'team')").bind(org).run();
      await plannerDb
        .prepare(
          `INSERT INTO conversations (id, organization_id, title, tags, created_at)
           WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
           SELECT ? || '_' || i, ?, 'Captured', '["claude-code"]', datetime('now', '-' || (2001 - i) || ' minutes') FROM n`,
        )
        .bind(`conv_${org}`, org)
        .run();
      await insertConversation(plannerDb, `conv_${org}_memory`, org, "Memory", null, [DEFAULT_CONVERSATION_TAG], {});

      const found = metered(plannerDb);
      expect(await findOrCreateDefaultConversation(found.db, org)).toEqual({ id: `conv_${org}_memory`, created: false });
      // One statement, the indexed one: the walk below never runs.
      expect(found.reads, planner).toHaveLength(1);
      expect(found.reads[0], planner).toBeLessThanOrEqual(10);

      // What the old lookup, kept only as the fallback, reads to find the same row.
      const walked = metered(plannerDb);
      expect(await getUnindexedDefaultConversationId(walked.db, org)).toEqual({ id: `conv_${org}_memory` });
      expect(walked.reads[0], planner).toBeGreaterThan(2000);
    }
  });
});
