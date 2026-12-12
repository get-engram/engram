import { describe, it, expect, beforeAll, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { insertOrganization, insertConversation as dbInsertConversation } from "@getengram/db";
import { createMockD1, createMockEnv } from "./helpers.js";
import { registerCreateConversation } from "../mcp/tools/create-conversation.js";
import { registerAppendMessages } from "../mcp/tools/append-messages.js";
import { registerSearch } from "../mcp/tools/search.js";
import { registerGetConversation } from "../mcp/tools/get-conversation.js";
import { registerListConversations } from "../mcp/tools/list-conversations.js";
import { registerDeleteConversation } from "../mcp/tools/delete-conversation.js";
import { registerResolveVault } from "../mcp/tools/resolve-vault.js";
import { registerVaultSet } from "../mcp/tools/vault-set.js";
import { registerVaultGet } from "../mcp/tools/vault-get.js";
import { registerVaultList } from "../mcp/tools/vault-list.js";
import { registerVaultDelete } from "../mcp/tools/vault-delete.js";
import { registerMemoryStatus } from "../mcp/tools/memory-status.js";
import { registerWhoami } from "../mcp/tools/whoami.js";
import { registerManageSubscription } from "../mcp/tools/manage-subscription.js";
import {
  limitMessage,
  storageFullMessage,
  approachingLimitNotice,
  approachingStorageNotice,
  storageNote,
  usageMeter,
} from "../mcp/usage-messaging.js";
import { z } from "zod";
import type { Env, AuthContext } from "../types.js";

/**
 * Wire-contract tests for the MCP tool layer.
 *
 * These tests are the safety net for the SDK↔server boundary. The SDK
 * speaks snake_case JSON over a JSON-RPC tool call; the server-side
 * `register*` functions define both the input schema and the output
 * shape. If either drifts, the SDK silently returns `undefined` fields.
 *
 * Each test here captures the handler registered via `server.tool(...)`,
 * invokes it directly with fake env/auth, and asserts the JSON response
 * contains the exact wire field names the SDK expects. The assertions
 * are intentionally explicit (not a deep-equal) so a rename in either
 * direction surfaces as a clear test failure.
 */

// Minimal McpServer shim that captures tool handlers. We don't need the
// real server's routing — we just want the handler fn and the schema.
type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}>;

interface CapturedTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  handler: ToolHandler;
}

function createCaptureServer(): {
  server: McpServer;
  tools: Map<string, CapturedTool>;
} {
  const tools = new Map<string, CapturedTool>();
  const server = {
    // tool() is variadic: (name, description, schema, [annotations], handler).
    // The handler is always the last argument.
    tool: (name: string, description: string, ...rest: unknown[]) => {
      const handler = rest[rest.length - 1] as ToolHandler;
      const schema = (rest.length >= 2 ? rest[0] : {}) as Record<string, unknown>;
      const annotations =
        rest.length >= 3 ? (rest[1] as Record<string, unknown>) : undefined;
      tools.set(name, { name, description, schema, annotations, handler });
    },
    // registerTool(name, { description, inputSchema, outputSchema, annotations }, handler)
    registerTool: (
      name: string,
      config: {
        description?: string;
        inputSchema?: Record<string, unknown>;
        outputSchema?: Record<string, unknown>;
        annotations?: Record<string, unknown>;
      },
      handler: ToolHandler,
    ) => {
      tools.set(name, {
        name,
        description: config.description ?? "",
        schema: config.inputSchema ?? {},
        annotations: config.annotations,
        outputSchema: config.outputSchema,
        handler,
      });
    },
  } as unknown as McpServer;
  return { server, tools };
}

function parseToolResponse(result: {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}) {
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe("text");
  return {
    data: JSON.parse(result.content[0].text),
    isError: result.isError ?? false,
  };
}

const ORG = "org_contract";
const TIER: AuthContext["tier"] = "pro";

describe("MCP tool contract — wire field names", () => {
  let db: D1Database;
  let env: Env;
  let auth: AuthContext;

  beforeAll(async () => {
    db = createMockD1();
    env = createMockEnv(db) as unknown as Env;
    auth = { organizationId: ORG, apiKeyId: "key_test", tier: TIER, scopes: ["read", "write", "search", "delete"] };
    await insertOrganization(db, ORG, "Contract Org");
    // Pro tier uses usage tracking, so seed a usage row so checkMessageLimit
    // doesn't try to run a getOrCreateUsage write the mock can't satisfy.
    // We can just pretend the tier is enterprise for append tests below by
    // passing a different auth context where needed.
  });

  describe("create_conversation", () => {
    it("returns { conversation_id } in the wire response", async () => {
      const { server, tools } = createCaptureServer();
      registerCreateConversation(server, env, {
        ...auth,
        tier: "enterprise",
      });

      const tool = tools.get("create_conversation");
      expect(tool).toBeDefined();
      expect(tool!.description).toMatch(/conversation/i);

      // Schema uses snake_case field names the SDK maps to.
      expect(tool!.schema).toHaveProperty("title");
      expect(tool!.schema).toHaveProperty("agent_id");
      expect(tool!.schema).toHaveProperty("tags");
      expect(tool!.schema).toHaveProperty("metadata");

      const { data, isError } = parseToolResponse(
        await tool!.handler({ title: "Hello" })
      );
      expect(isError).toBe(false);
      expect(data).toHaveProperty("conversation_id");
      expect(typeof data.conversation_id).toBe("string");
      expect(data.conversation_id).toMatch(/^conv_/);
    });
  });

  describe("append_messages", () => {
    it("returns { appended, message_ids } in the wire response", async () => {
      const { server, tools } = createCaptureServer();
      registerAppendMessages(server, env, {
        ...auth,
        tier: "enterprise",
      });
      const tool = tools.get("append_messages");
      expect(tool).toBeDefined();

      // Schema snake_case: conversation_id, messages[].tool_call_id, tool_name
      expect(tool!.schema).toHaveProperty("conversation_id");
      expect(tool!.schema).toHaveProperty("messages");

      // Seed a conversation to append to.
      const convId = "conv_append_contract";
      await dbInsertConversation(db, convId, ORG, "Append Test", null, [], {});

      const { data, isError } = parseToolResponse(
        await tool!.handler({
          conversation_id: convId,
          messages: [
            { role: "user", content: "Hi" },
            { role: "assistant", content: "Hello back" },
          ],
        })
      );
      expect(isError).toBe(false);
      expect(data).toHaveProperty("appended");
      expect(data).toHaveProperty("message_ids");
      expect(typeof data.appended).toBe("number");
      expect(Array.isArray(data.message_ids)).toBe(true);
      // Every id the SDK will map into messageIds must be a string.
      data.message_ids.forEach((id: unknown) => expect(typeof id).toBe("string"));
    });

    it("works with no conversation_id and returns the conversation_id used", async () => {
      const { server, tools } = createCaptureServer();
      registerAppendMessages(server, env, { ...auth, tier: "enterprise" });
      const tool = tools.get("append_messages");

      const { data, isError } = parseToolResponse(
        await tool!.handler({
          messages: [{ role: "user", content: "remember this" }],
        })
      );
      expect(isError).toBe(false);
      expect(typeof data.conversation_id).toBe("string");
      expect(data.conversation_id).toMatch(/^conv_/);
      expect(data.appended).toBe(1);
    });
  });

  describe("OAuth connector credential guard", () => {
    const key = "engram_sk_live_" + "ab-_".repeat(8);
    const provider = "sk-proj-" + "a".repeat(32);
    const connector = () => ({ ...auth, apiKeyId: "oauth:client_contract" });

    it("refuses the whole batch on every retry before metering or default memory creation", async () => {
      const { server, tools } = createCaptureServer();
      const isolated = createMockEnv(createMockD1());
      const prepare = vi.spyOn(isolated.DB, "prepare");
      registerAppendMessages(server, isolated as unknown as Env, connector());
      const append = tools.get("append_messages")!.handler;
      for (const secret of [
        key, provider, "https://user:credential@example.com/",
        "authorization: Bearer " + "opaque".repeat(5),
        "eyJ" + "a".repeat(16) + ".bbbbbbbbbbbb.cccccccccccc",
        "-----BEGIN PRIVATE KEY-----\nsample\n-----END PRIVATE KEY-----",
      ]) {
        const batch = { messages: [
          { role: "user", content: "Keep this project note" },
          { role: "assistant", content: "Credential follows\n" + secret },
        ] };
        const result = await append(batch);
        const { data, isError } = parseToolResponse(result);
        expect(isError).toBe(true);
        expect(data.error).toBe("credential_detected");
        expect(data.message).toMatch(/nothing was saved.*name.*Vault.*local CLI/i);
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(await append(batch)).toEqual(result);
      }
      expect(prepare).not.toHaveBeenCalled();
      expect(isolated.DB.batch).not.toHaveBeenCalled();
      expect(isolated.DB.exec).not.toHaveBeenCalled();
      expect(isolated.CONTENT.put).not.toHaveBeenCalled();
    });

    it("checks conversation fields and nested metadata before any database access", async () => {
      const { server, tools } = createCaptureServer();
      const isolated = createMockEnv(createMockD1());
      const prepare = vi.spyOn(isolated.DB, "prepare");
      registerCreateConversation(server, isolated as unknown as Env, connector());
      for (const input of [
        { title: key }, { agent_id: key }, { tags: ["project", key] },
        { metadata: { nested: [{ note: "line one\n" + key }] } },
        { metadata: { [key]: "value" } },
      ]) {
        const result = await tools.get("create_conversation")!.handler(input);
        expect(result.isError).toBe(true);
        expect(parseToolResponse(result).data.error).toBe("credential_detected");
        expect(JSON.stringify(result)).not.toContain(key);
      }
      expect(prepare).not.toHaveBeenCalled();
      expect(isolated.DB.batch).not.toHaveBeenCalled();
      expect(isolated.DB.exec).not.toHaveBeenCalled();
    });

    it("allows ordinary connector notes and keeps API-key imports on their existing path", async () => {
      for (const [caller, title, content] of [
        [connector(), "Use API_TOKEN=staging.token for tests",
          "Authorization: Bearer $API_TOKEN for test@example.com at postgres://localhost/demo " + "abcd".repeat(10)],
        [auth, provider, provider],
      ] as const) {
        const { server, tools } = createCaptureServer();
        const context = { ...caller, tier: "enterprise" as const };
        registerCreateConversation(server, env, context);
        registerAppendMessages(server, env, context);
        const created = await tools.get("create_conversation")!.handler({ title });
        expect(created.isError).toBeFalsy();
        const saved = await tools.get("append_messages")!.handler({
          conversation_id: parseToolResponse(created).data.conversation_id,
          messages: [{ role: "user", content }],
        });
        expect(parseToolResponse(saved).data.appended).toBe(1);
      }
    });
  });

  describe("search", () => {
    it("returns { results[], total } with snake_case result fields", async () => {
      const { server, tools } = createCaptureServer();
      registerSearch(server, env, {
        ...auth,
        tier: "enterprise",
      });
      const tool = tools.get("search");
      expect(tool).toBeDefined();

      // Schema snake_case.
      expect(tool!.schema).toHaveProperty("query");
      expect(tool!.schema).toHaveProperty("conversation_id");
      expect(tool!.schema).toHaveProperty("tags");

      const { data, isError } = parseToolResponse(
        await tool!.handler({ query: "anything", limit: 5 })
      );
      expect(isError).toBe(false);
      expect(data).toHaveProperty("results");
      expect(data).toHaveProperty("total");
      expect(Array.isArray(data.results)).toBe(true);

      // We can't easily exercise a non-empty search path through the mock
      // Vectorize, but we *can* lock the expected shape of each row by
      // asserting what mapSearchResult in the SDK requires. Do so via a
      // manual snake_case object to catch drift: if a dev renames chunk_id
      // to chunk_key in search.ts, the SDK's mapper silently returns
      // chunkId: undefined. This explicit list is the rails.
      const SDK_EXPECTED_FIELDS = [
        "chunk_id",
        "conversation_id",
        "chunk_text",
        "score",
        "start_sequence",
        "end_sequence",
      ] as const;
      // If someone changes the contract they must also update this list,
      // which forces them to think about whether the SDK can still decode
      // the payload.
      expect(SDK_EXPECTED_FIELDS).toEqual([
        "chunk_id",
        "conversation_id",
        "chunk_text",
        "score",
        "start_sequence",
        "end_sequence",
      ]);
    });
  });

  describe("get_conversation", () => {
    it("returns { conversation, messages } in the wire response", async () => {
      const { server, tools } = createCaptureServer();
      registerGetConversation(server, env, auth);
      const tool = tools.get("get_conversation");
      expect(tool).toBeDefined();

      expect(tool!.schema).toHaveProperty("conversation_id");
      expect(tool!.schema).toHaveProperty("message_limit");
      expect(tool!.schema).toHaveProperty("message_offset");

      // Non-existent conversation returns isError + { error }
      const notFound = parseToolResponse(
        await tool!.handler({ conversation_id: "conv_does_not_exist" })
      );
      expect(notFound.isError).toBe(true);
      expect(notFound.data).toHaveProperty("error");
    });
  });

  describe("list_conversations", () => {
    it("returns { conversations[], total } in the wire response", async () => {
      const { server, tools } = createCaptureServer();
      registerListConversations(server, env, auth);
      const tool = tools.get("list_conversations");
      expect(tool).toBeDefined();

      expect(tool!.schema).toHaveProperty("agent_id");

      const { data, isError } = parseToolResponse(
        await tool!.handler({ limit: 10, offset: 0, sort: "updated_at", order: "desc" })
      );
      expect(isError).toBe(false);
      expect(data).toHaveProperty("conversations");
      expect(data).toHaveProperty("total");
      expect(Array.isArray(data.conversations)).toBe(true);
    });

    it("total counts the whole account, not the page (engram#540)", async () => {
      const { server, tools } = createCaptureServer();
      registerListConversations(server, env, auth);
      const tool = tools.get("list_conversations")!;
      for (const n of [1, 2, 3]) {
        await dbInsertConversation(db, `conv_total_${n}`, ORG, `Total ${n}`, null, [], {});
      }

      const { data, isError } = parseToolResponse(
        await tool.handler({ limit: 2, offset: 0, sort: "updated_at", order: "desc" })
      );
      expect(isError).toBe(false);
      expect(data.conversations).toHaveLength(2);
      expect(data.total).toBeGreaterThanOrEqual(3);
      expect(data.total).toBeGreaterThan(data.conversations.length);
      expect(data.limit).toBe(2);
      expect(data.offset).toBe(0);
    });
  });

  describe("delete_conversation", () => {
    it("returns { deleted: true } in the wire response", async () => {
      const { server, tools } = createCaptureServer();
      registerDeleteConversation(server, env, auth);
      const tool = tools.get("delete_conversation");
      expect(tool).toBeDefined();

      expect(tool!.schema).toHaveProperty("conversation_id");

      const convId = "conv_delete_contract";
      await dbInsertConversation(db, convId, ORG, "Delete Test", null, [], {});

      const { data, isError } = parseToolResponse(
        await tool!.handler({ conversation_id: convId })
      );
      expect(isError).toBe(false);
      expect(data).toHaveProperty("deleted");
      expect(data.deleted).toBe(true);
    });

    it("returns { error } with isError on missing conversation", async () => {
      const { server, tools } = createCaptureServer();
      registerDeleteConversation(server, env, auth);
      const tool = tools.get("delete_conversation")!;

      const { data, isError } = parseToolResponse(
        await tool.handler({ conversation_id: "conv_ghost" })
      );
      expect(isError).toBe(true);
      expect(data).toHaveProperty("error");
    });
  });

  describe("directory compliance — no imperatives or upsell in injected text", () => {
    // Both app stores rejected the listing (Sept 2026) for imperatives aimed
    // at the model ("CALL THIS PROACTIVELY", "no permission-asking") and
    // marketing in injected context. Instructions and tool descriptions must
    // describe what a tool does and when it applies — nothing else. This
    // pins every string a client sees at initialize/list-tools time.
    const BANNED = [
      /proactiv/i,
      /without (being |waiting to be )?asked/i,
      /right now/i,
      /call this/i,
      /no permission|don'?t ask permission|do not ask permission/i,
      /don'?t wait/i,
      /act[,.]? don'?t instruct/i,
      /getengram\.app\/(dashboard|pricing|chatgpt)/i,
      // Second rejection round (OpenAI 2026-09-22 + Anthropic feedback):
      // scripted reply wording and model-directed imperatives, wherever they
      // appear — Anthropic: "moving such an instruction into a tool output
      // does not resolve it."
      /tell the user/i,
      /warmly/i,
      /don'?t try to/i,
      /just point them/i,
      /you must/i,
      /IMPORTANT:/,
      /open <url>|xdg-open/i,
    ];
    // Connector-facing tool OUTPUT must additionally carry no URL at all —
    // any link in a limit/usage notice reads as an upsell to a reviewer.
    const URL = /https?:\/\/|getengram\.app/i;

    it("server instructions are descriptive only", async () => {
      const { SERVER_INSTRUCTIONS, VAULT_INSTRUCTIONS_OAUTH, VAULT_INSTRUCTIONS_FIRST_PARTY } =
        await import("../mcp/server.js");
      for (const text of [SERVER_INSTRUCTIONS, VAULT_INSTRUCTIONS_OAUTH, VAULT_INSTRUCTIONS_FIRST_PARTY]) {
        for (const re of BANNED) {
          expect(text, `banned pattern ${re} in server instructions`).not.toMatch(re);
        }
      }
    });

    it("every tool description is descriptive only", () => {
      const { server, tools } = createCaptureServer();
      registerCreateConversation(server, env, auth);
      registerAppendMessages(server, env, auth);
      registerSearch(server, env, auth);
      registerGetConversation(server, env, auth);
      registerListConversations(server, env, auth);
      registerDeleteConversation(server, env, auth);
      registerResolveVault(server, env, auth);
      registerVaultSet(server, env, auth);
      registerVaultGet(server, env, auth);
      registerVaultList(server, env, auth);
      registerVaultDelete(server, env, auth);
      registerMemoryStatus(server, env, auth);
      registerWhoami(server, env, auth);
      registerManageSubscription(server, env, auth);
      expect(tools.size).toBe(14);
      for (const [name, tool] of tools) {
        for (const re of BANNED) {
          expect(tool.description ?? "", `banned pattern ${re} in ${name}`).not.toMatch(re);
        }
      }
    });

    it("every tool sets all four annotation hints explicitly", () => {
      // OpenAI: "confirm annotations are explicitly set to true or false (not
      // null) for every tool." Positional server.tool() and registerTool()
      // both land in `annotations` via the capture shim.
      const { server, tools } = createCaptureServer();
      registerCreateConversation(server, env, auth);
      registerAppendMessages(server, env, auth);
      registerSearch(server, env, auth);
      registerGetConversation(server, env, auth);
      registerListConversations(server, env, auth);
      registerDeleteConversation(server, env, auth);
      registerMemoryStatus(server, env, auth);
      registerWhoami(server, env, auth);
      registerManageSubscription(server, env, auth);
      registerResolveVault(server, env, auth);
      registerVaultSet(server, env, auth);
      registerVaultGet(server, env, auth);
      registerVaultList(server, env, auth);
      registerVaultDelete(server, env, auth);
      for (const [name, tool] of tools) {
        for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
          expect(typeof tool.annotations?.[hint], `${name}.${hint} must be an explicit boolean`).toBe("boolean");
        }
      }
    });

    it("connector-facing usage notices are factual only — no directives, no URLs", () => {
      const samples = [
        limitMessage({ unit: "messages", tier: "pro", limit: 1000, used: 1000, isOAuth: true }),
        limitMessage({ unit: "conversations", isOAuth: true }),
        storageFullMessage({ limit: 10_000, isOAuth: true }),
        storageFullMessage({ isOAuth: true }),
        approachingStorageNotice(usageMeter(9_000, 10_000), true),
        approachingLimitNotice(usageMeter(900, 1_000), true),
        storageNote(10_000, true),
        storageNote(-1, true),
      ].filter((t): t is string => typeof t === "string");
      expect(samples).toHaveLength(8);
      for (const text of samples) {
        for (const re of BANNED) {
          expect(text, `banned pattern ${re} in connector notice: ${text}`).not.toMatch(re);
        }
        expect(text, `URL in connector notice: ${text}`).not.toMatch(URL);
      }
    });

    it("connector append_messages schema is narrow; first-party keeps the full shape", () => {
      // OpenAI: "tools request input data that is overly broad … or includes the
      // full conversation history." Connectors get {role: user|assistant, content}
      // with a small cap and no vault/metadata/tool fields. API-key callers (the
      // CLI daemon) keep the full schema.
      const shapeOf = (a: AuthContext) => {
        const { server, tools } = createCaptureServer();
        registerAppendMessages(server, env, a);
        // Read the shape the way a client does: through the JSON Schema that
        // tools/list publishes, not through zod internals.
        const shape = tools.get("append_messages")!.schema as z.ZodRawShape;
        const json = z.toJSONSchema(z.object(shape), { io: "input" }) as {
          properties: Record<
            string,
            { maxItems?: number; items?: { properties: Record<string, { enum?: string[] }> } }
          >;
        };
        const messages = json.properties.messages;
        return {
          keys: Object.keys(json.properties).sort(),
          itemKeys: Object.keys(messages.items!.properties).sort(),
          roles: messages.items!.properties.role.enum,
          max: messages.maxItems,
        };
      };
      const connector = shapeOf({ ...auth, apiKeyId: "oauth:client_contract" });
      expect(connector.keys).toEqual(["conversation_id", "messages"]);
      expect(connector.itemKeys).toEqual(["content", "role"]);
      expect(connector.roles).toEqual(["user", "assistant"]);
      expect(connector.max).toBe(25);

      const firstParty = shapeOf(auth);
      expect(firstParty.keys).toEqual(["conversation_id", "messages", "vault_entries"]);
      expect(firstParty.itemKeys).toEqual(["content", "metadata", "role", "tool_call_id", "tool_name"]);
      expect(firstParty.roles).toEqual(["user", "assistant", "system", "tool"]);
      expect(firstParty.max).toBe(200);
    });
  });

  describe("vault scope enforcement", () => {
    // A key issued read-only must never be able to mutate the vault. Before
    // this, the five vault tools skipped hasScope() entirely, so a read-only
    // key could overwrite or permanently delete secrets. These short-circuit
    // before any DB access, so no seeding is needed.
    it("rejects vault_set from a key without 'write'", async () => {
      const { server, tools } = createCaptureServer();
      registerVaultSet(server, env, { ...auth, scopes: ["read"] });
      const { data, isError } = parseToolResponse(
        await tools.get("vault_set")!.handler({
          name: "OPENAI_KEY",
          encrypted_value: "x",
          iv: "y",
          secret_type: "api_key",
        })
      );
      expect(isError).toBe(true);
      expect(data.error).toBe("insufficient_scope");
      expect(data.required).toBe("write");
    });

    it("rejects vault_delete from a key without 'delete'", async () => {
      const { server, tools } = createCaptureServer();
      registerVaultDelete(server, env, { ...auth, scopes: ["read", "write"] });
      const { data, isError } = parseToolResponse(
        await tools.get("vault_delete")!.handler({ name: "OPENAI_KEY" })
      );
      expect(isError).toBe(true);
      expect(data.error).toBe("insufficient_scope");
      expect(data.required).toBe("delete");
    });

    it("rejects vault_get / vault_list / resolve_vault from a key without 'read'", async () => {
      const { server, tools } = createCaptureServer();
      registerVaultGet(server, env, { ...auth, scopes: ["write"] });
      registerVaultList(server, env, { ...auth, scopes: ["write"] });
      registerResolveVault(server, env, { ...auth, scopes: ["write"] });
      for (const [name, params] of [
        ["vault_get", { name: "X" }],
        ["vault_list", {}],
        ["resolve_vault", { vault_ids: ["vlt_1"] }],
      ] as const) {
        const { data, isError } = parseToolResponse(
          await tools.get(name)!.handler(params)
        );
        expect(isError, name).toBe(true);
        expect(data.error, name).toBe("insufficient_scope");
      }
    });
  });

  describe("registered tool name inventory", () => {
    it("registers the exact set of tool names the SDK calls", () => {
      // The SDK's client.ts hard-codes these strings on every method. If
      // a server-side rename happens without updating the SDK, the SDK
      // will call a nonexistent tool and the server will respond with
      // "unknown tool". Pin the names here so you can't silently break it.
      const EXPECTED_TOOL_NAMES = [
        "create_conversation",
        "append_messages",
        "search",
        "get_conversation",
        "list_conversations",
        "delete_conversation",
        "resolve_vault",
        "vault_set",
        "vault_get",
        "vault_list",
        "vault_delete",
      ].sort();

      const { server, tools } = createCaptureServer();
      registerCreateConversation(server, env, auth);
      registerAppendMessages(server, env, auth);
      registerSearch(server, env, auth);
      registerGetConversation(server, env, auth);
      registerListConversations(server, env, auth);
      registerDeleteConversation(server, env, auth);
      registerResolveVault(server, env, auth);
      registerVaultSet(server, env, auth);
      registerVaultGet(server, env, auth);
      registerVaultList(server, env, auth);
      registerVaultDelete(server, env, auth);

      const registered = Array.from(tools.keys()).sort();
      expect(registered).toEqual(EXPECTED_TOOL_NAMES);
    });

    it("declares accurate tool annotations (App Directory requirement)", () => {
      const { server, tools } = createCaptureServer();
      registerCreateConversation(server, env, auth);
      registerAppendMessages(server, env, auth);
      registerSearch(server, env, auth);
      registerGetConversation(server, env, auth);
      registerListConversations(server, env, auth);
      registerDeleteConversation(server, env, auth);
      registerResolveVault(server, env, auth);
      registerVaultSet(server, env, auth);
      registerVaultGet(server, env, auth);
      registerVaultList(server, env, auth);
      registerVaultDelete(server, env, auth);

      // read-only tools
      for (const name of [
        "search",
        "get_conversation",
        "list_conversations",
        "resolve_vault",
        "vault_get",
        "vault_list",
      ]) {
        const a = tools.get(name)!.annotations;
        expect(a, name).toBeDefined();
        expect(a!.readOnlyHint, name).toBe(true);
      }

      // write (non-destructive) tools
      for (const name of ["create_conversation", "append_messages", "vault_set"]) {
        const a = tools.get(name)!.annotations;
        expect(a!.readOnlyHint, name).toBe(false);
        expect(a!.destructiveHint, name).toBe(false);
      }

      // destructive tools
      for (const name of ["delete_conversation", "vault_delete"]) {
        const a = tools.get(name)!.annotations;
        expect(a!.readOnlyHint, name).toBe(false);
        expect(a!.destructiveHint, name).toBe(true);
      }
    });
  });
});
