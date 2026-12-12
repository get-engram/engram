import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { createMcpServer } from "../mcp/server.js";
import { v1 } from "../routes/v1.js";
import type { AuthContext, Env } from "../types.js";
import { createMockEnv } from "./helpers.js";
import { applyAllMigrations } from "./miniflare.js";

// Exercise the skills through the SDK client. Unlike calling handlers directly,
// listTools + callTool validates each response against its published JSON schema.
it("resumes a private Codex handoff across sessions and honors team and account visibility", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "codex-handoff" },
  });
  const clients: Client[] = [];
  const owner: AuthContext = {
    organizationId: "org_codex",
    apiKeyId: "oauth:codex",
    tier: "team",
    scopes: ["read", "write", "search"],
  };
  const teammate = { ...owner, apiKeyId: "key_reader", seatId: "seat_reader" };

  try {
    const db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    await db.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(owner.organizationId, "Demo").run();
    const env = createMockEnv(db) as unknown as Env;
    async function connect(auth: AuthContext) {
      const server = createMcpServer(env, auth);
      const client = new Client({ name: "handoff-test", version: "1.0" });
      clients.push(client);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      await client.connect(ct);
      const { tools } = await client.listTools();
      if (auth === owner) expect(tools.some((tool) => tool.name.includes("vault"))).toBe(false);
      return client;
    }
    async function call(client: Client, name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).not.toBe(true);
      expect(result.structuredContent, name).toBeDefined();
      return result.structuredContent as Record<string, unknown>;
    }

    const first = await connect(owner);
    expect(await call(first, "memory_status", {})).toHaveProperty("activation");
    const search = { project: "Atlas", query: "demo inbox", limit: 5 };
    expect(await call(first, "search", search)).toMatchObject({ total: 0, tip: expect.any(String) });
    const title = "Atlas — demo inbox";
    const note = { role: "assistant", content: "The sandbox routing test passed. Next, verify staging." };
    const { conversation_id } = await call(first, "create_conversation", {
      title, visibility: "private", agent_id: "codex", tags: ["codex", "handoff"],
    });
    expect(conversation_id).toBeTruthy();
    expect(await call(first, "append_messages", { conversation_id, messages: [note] }))
      .toMatchObject({ conversation_id, appended: 1, tip: expect.any(String) });
    await first.close();
    clients.pop();

    const next = await connect(owner);
    const list = { tags: ["handoff"], limit: 10, sort: "updated_at", order: "desc" };
    const read = { conversation_id, message_offset: 0, message_limit: 8 };
    expect(await call(next, "list_conversations", list))
      .toMatchObject({ conversations: [{ id: conversation_id, title, message_count: 1 }] });
    expect(await call(next, "get_conversation", read)).toMatchObject({ messages: [note] });

    const other = await connect(teammate);
    expect(await call(other, "list_conversations", list)).toMatchObject({ conversations: [], total: 0 });
    const denied = await other.callTool({ name: "get_conversation", arguments: read });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain(note.content);

    const rest = async (auth: AuthContext) => {
      const app = new Hono<{ Bindings: Env; Variables: { auth: AuthContext } }>();
      app.use("*", async (c, proceed) => {
        c.set("auth", auth);
        await proceed();
      });
      app.route("/api/v1", v1);
      return app.request(`/api/v1/conversations/${conversation_id}`, {}, env);
    };
    expect((await rest(owner)).status).toBe(200);
    expect((await rest(teammate)).status).toBe(404);

    await db.prepare("UPDATE organizations SET assistant_can_read_bodies = 0, assistant_can_read_cross_conversation = 0 WHERE id = ?")
      .bind(owner.organizationId).run();
    const restricted = await call(next, "get_conversation", read);
    expect(restricted).toMatchObject({ privacy_notice: expect.any(String), messages: [{ body_hidden: true }] });
    expect(JSON.stringify(restricted)).not.toContain(note.content);
    expect(await call(next, "list_conversations", list)).toMatchObject({ privacy_notice: expect.any(String), total: 0 });
    expect(await call(next, "search", search)).toMatchObject({ privacy_notice: expect.any(String), total: 0 });
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await mf.dispose();
  }
}, 30_000);
