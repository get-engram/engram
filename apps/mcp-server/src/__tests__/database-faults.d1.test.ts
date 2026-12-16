import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../mcp/server.js";
import { memories } from "../routes/memories.js";
import { v1 } from "../routes/v1.js";
import { appendMessages } from "../services/conversation.js";
import { isMutation } from "../services/resilient-d1.js";
import type { AuthContext, Env } from "../types.js";
import { createMockEnv } from "./helpers.js";
import { applyAllMigrations } from "./miniflare.js";

/**
 * Two faults every surface has to get right, against real SQLite: the
 * account's sharing settings cannot be read, and the database is full.
 */
describe("when the database fails part of the way", () => {
  const auth: AuthContext = {
    organizationId: "org_faults",
    apiKeyId: "key_faults",
    tier: "pro",
    scopes: ["read", "write", "search", "delete"],
  };
  const SAID = "The harbour gate code changed on Tuesday.";
  const conversationId = "conv_faults";
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let messageId: string;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "database-faults" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    env = createMockEnv(db) as unknown as Env;
    await db.batch([
      db.prepare("INSERT INTO organizations (id, name) VALUES ('org_faults', 'Demo')"),
      db.prepare("INSERT INTO conversations (id, organization_id, title) VALUES (?, 'org_faults', 'Harbour')").bind(conversationId),
    ]);
    const [saved] = await appendMessages(env, auth.organizationId, conversationId, [{ role: "user", content: SAID }]);
    messageId = saved.id;
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The same database, except that the statements `fails` picks throw `error` when they run. */
  function failing(fails: (sql: string) => boolean, error: string): { on: Env; failed: () => number } {
    let failed = 0;
    const fault = async (): Promise<never> => {
      failed++;
      throw new Error(error);
    };
    const broken = { bind: () => broken, first: fault, run: fault, all: fault, raw: fault };
    const faulty = new Proxy(db, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => (fails(sql) ? broken : target.prepare(sql));
        if (key === "batch") {
          return (stmts: unknown[]) =>
            stmts.includes(broken) ? fault() : target.batch(stmts as D1PreparedStatement[]);
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { on: { ...env, DB: faulty } as Env, failed: () => failed };
  }

  async function tool(on: Env, name: string, args: Record<string, unknown>) {
    const server = createMcpServer(on, auth);
    const client = new Client({ name: "faults-test", version: "1.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      const result = await client.callTool({ name, arguments: args });
      return { failed: result.isError === true, text: JSON.stringify(result) };
    } finally {
      await client.close();
    }
  }

  async function rest(on: Env, path: string) {
    const app = new Hono<{ Bindings: Env; Variables: { auth: AuthContext } }>();
    app.use("*", async (c, next) => {
      c.set("auth", auth);
      await next();
    });
    app.onError((_err, c) => c.json({ error: "failed" }, 500));
    app.route("/api/v1", v1);
    app.route("/api/memories", memories);
    const res = await app.request(path, {}, on);
    return { failed: res.status === 500, text: await res.text() };
  }

  const surfaces: Array<[string, (on: Env) => Promise<{ failed: boolean; text: string }>]> = [
    ["get_conversation", (on) => tool(on, "get_conversation", { conversation_id: conversationId })],
    ["search", (on) => tool(on, "search", { query: "harbour gate" })],
    ["list_conversations", (on) => tool(on, "list_conversations", {})],
    ["REST conversation", (on) => rest(on, `/api/v1/conversations/${conversationId}`)],
    ["REST search", (on) => rest(on, "/api/v1/search?q=harbour+gate")],
    ["REST list", (on) => rest(on, "/api/v1/conversations")],
    ["REST revisions", (on) => rest(on, `/api/v1/conversations/${conversationId}/messages/${messageId}/revisions`)],
    ["dashboard search", (on) => rest(on, "/api/memories/search?q=harbour+gate")],
  ];
  const gives = new Set(["get_conversation", "search", "REST conversation", "REST search", "dashboard search"]);

  it("shows nothing when it cannot tell whether the account lets its text be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const blind = failing((sql) => sql.includes("assistant_can_read_bodies"), "D1_ERROR: Network connection lost.");
    for (const [name, ask] of surfaces) {
      const open = await ask(env);
      expect(open.failed, name).toBe(false);
      if (gives.has(name)) expect(open.text, name).toContain(SAID);

      const before = blind.failed();
      const answer = await ask(blind.on);
      expect(blind.failed(), name).toBe(before + 1);
      expect(answer.failed, name).toBe(true);
      expect(answer.text, name).not.toContain("harbour");
      expect(answer.text, name).not.toContain("Harbour");
    }
  });

  it("goes on finding and reading what is saved when the database is full, and says why a save must wait", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const full = failing(isMutation, "D1_ERROR: Exceeded maximum DB size.");
    for (const [name, ask] of surfaces) {
      const answer = await ask(full.on);
      expect(answer.failed, name).toBe(false);
      if (gives.has(name)) expect(answer.text, name).toContain(SAID);
    }

    expect(full.failed()).toBeGreaterThan(0);

    const save = await tool(full.on, "append_messages", {
      conversation_id: conversationId,
      messages: [{ role: "user", content: "one more" }],
    });
    expect(save.failed).toBe(true);
    expect(save.text).toContain("writes_paused");
    expect(save.text).not.toContain("DB size");
    expect((await db.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())?.n).toBe(1);
  });
});
