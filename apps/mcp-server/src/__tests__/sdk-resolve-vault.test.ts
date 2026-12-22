import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Engram, type Message } from "@getengram/sdk";
import { insertVaultEntries } from "@getengram/db";
import { createMockD1, createMockEnv } from "./helpers.js";
import { createMcpServer } from "../mcp/server.js";
import type { Env, AuthContext } from "../types.js";

/**
 * SDK <-> server contract for resolve_vault. The SDK's resolveSecrets
 * sends ids in calls of a fixed size, and the tool's input schema caps
 * vault_ids per call; a call over the cap is refused whole. These tests
 * drive the real SDK against a real McpServer over an in-memory transport,
 * so the size the SDK sends and the cap the server takes can't drift apart
 * unnoticed: deployed SDKs keep sending their size after the server changes.
 */

type CallResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

const ORG = "org_sdk_resolve";
const CONVERSATION = "conv_sdk_resolve";

/** A tools/call answer the way the server streams it to the SDK. */
function streamed(id: unknown, result: unknown): Response {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  return new Response(`event: message\ndata: ${body}`, { status: 200 });
}

function message(content: string): Message {
  return {
    id: "msg_sdk_resolve",
    conversationId: CONVERSATION,
    role: "user",
    content,
    toolCallId: null,
    toolName: null,
    sequence: 1,
    metadata: {},
    createdAt: "2026-12-21 10:00:00",
  };
}

describe("SDK resolveSecrets against the real resolve_vault", () => {
  let env: Env;
  let client: Client;
  let server: ReturnType<typeof createMcpServer>;

  beforeAll(async () => {
    env = createMockEnv(createMockD1()) as unknown as Env;
    const auth: AuthContext = {
      organizationId: ORG,
      apiKeyId: "key_sdk_resolve",
      tier: "pro",
      scopes: ["read", "write", "search", "delete"],
    };
    server = createMcpServer(env, auth);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "sdk-resolve-vault-test", version: "0.0.0" });
    await client.connect(clientTransport);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await client.close();
    await server.close();
  });

  it("takes 50 ids in one call and refuses 51", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `vlt_cap${String(i).padStart(18, "0")}`);

    const fifty = (await client.callTool({
      name: "resolve_vault",
      arguments: { vault_ids: ids.slice(0, 50) },
    })) as CallResult;
    expect(fifty.isError).toBeFalsy();

    const fiftyOne = (await client.callTool({
      name: "resolve_vault",
      arguments: { vault_ids: ids },
    })) as CallResult;
    expect(fiftyOne.isError).toBe(true);
    expect(JSON.stringify(fiftyOne.content)).toContain("Input validation error");
  });

  it("resolves 120 tokens the SDK stored, in calls the server accepts", async () => {
    const engram = new Engram({
      apiKey: "engram_sk_live_test",
      baseUrl: "https://engram.example.test",
      vault: { encryptionKey: await Engram.generateVaultKey() },
    });
    const secrets = Array.from({ length: 120 }, (_, i) => `user${i}@example.com`);

    // Store through the SDK so the tokens and ciphertext are what it really
    // writes. The append itself is captured: the mock D1 can't run it.
    const appends: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const request = JSON.parse(init.body as string);
        appends.push(request.params.arguments);
        return streamed(request.id, {
          content: [{ type: "text", text: JSON.stringify({ appended: 1, message_ids: ["msg_sdk_resolve"] }) }],
        });
      }),
    );
    await engram.store({
      conversationId: CONVERSATION,
      messages: [{ role: "user", content: secrets.join(" ") }],
    });
    const [{ messages, vault_entries }] = appends as Array<{
      messages: Array<{ content: string }>;
      vault_entries: Array<{ id: string; encrypted_value: string; iv: string; secret_type: string }>;
    }>;
    expect(vault_entries).toHaveLength(120);
    await insertVaultEntries(
      env.DB,
      vault_entries.map((e) => ({
        id: e.id,
        organizationId: ORG,
        conversationId: CONVERSATION,
        messageId: null,
        secretType: e.secret_type,
        encryptedValue: e.encrypted_value,
        iv: e.iv,
        expiresAt: null,
      })),
    );

    // Every SDK request goes to the real server, schema validation included.
    const answers: CallResult[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const request = JSON.parse(init.body as string);
        const result = (await client.callTool(request.params)) as CallResult;
        answers.push(result);
        return streamed(request.id, result);
      }),
    );
    const [resolved] = await engram.resolveSecrets([message(messages[0].content)]);

    expect(answers.map((a) => a.isError ?? false)).toEqual([false, false, false]);
    expect(
      answers.map((a) => (JSON.parse(a.content![0].text!) as { total: number }).total),
    ).toEqual([50, 50, 20]);
    expect(resolved.content).toBe(secrets.join(" "));
  });
});
