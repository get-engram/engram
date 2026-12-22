import { describe, it, expect, vi, beforeEach } from "vitest";
import { Engram } from "../client.js";
import { EngramError, AuthenticationError, TimeoutError } from "../errors.js";

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function sseResponse(data: Record<string, unknown>, status = 200) {
  const jsonRpc = {
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{ type: "text", text: JSON.stringify(data) }],
    },
  };
  return {
    status,
    headers: new Headers(),
    text: () => Promise.resolve(`event: message\ndata: ${JSON.stringify(jsonRpc)}`),
  };
}

function errorResponse(message: string, status = 200) {
  const jsonRpc = {
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{ type: "text", text: message }],
      isError: true,
    },
  };
  return {
    status,
    headers: new Headers(),
    text: () => Promise.resolve(`event: message\ndata: ${JSON.stringify(jsonRpc)}`),
  };
}

describe("Engram SDK", () => {
  let engram: Engram;

  beforeEach(() => {
    vi.clearAllMocks();
    engram = new Engram({ apiKey: "engram_sk_live_test123" });
  });

  it("throws if apiKey is missing", () => {
    expect(() => new Engram({ apiKey: "" })).toThrow("apiKey is required");
  });

  it("uses default base URL", async () => {
    mockFetch.mockResolvedValueOnce(sseResponse({ conversation_id: "conv_abc" }));
    await engram.createConversation();

    expect(mockFetch).toHaveBeenCalledWith(
      "https://mcp.getengram.app/mcp",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer engram_sk_live_test123",
        }),
      }),
    );
  });

  it("uses custom base URL", async () => {
    const custom = new Engram({
      apiKey: "engram_sk_live_test",
      baseUrl: "http://localhost:8787",
    });
    mockFetch.mockResolvedValueOnce(sseResponse({ conversation_id: "conv_abc" }));
    await custom.createConversation();

    expect(mockFetch).toHaveBeenCalledWith(
      "http://localhost:8787/mcp",
      expect.anything(),
    );
  });

  describe("createConversation", () => {
    it("creates a conversation with no params", async () => {
      mockFetch.mockResolvedValueOnce(sseResponse({ conversation_id: "conv_123" }));
      const result = await engram.createConversation();
      expect(result).toEqual({ conversationId: "conv_123" });
    });

    it("passes title, agentId, tags, metadata", async () => {
      mockFetch.mockResolvedValueOnce(sseResponse({ conversation_id: "conv_456" }));
      await engram.createConversation({
        title: "Test",
        agentId: "agent-1",
        tags: ["dev"],
        metadata: { env: "test" },
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.params.arguments).toEqual({
        title: "Test",
        agent_id: "agent-1",
        tags: ["dev"],
        metadata: { env: "test" },
      });
    });
  });

  describe("store", () => {
    it("stores messages and returns IDs", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({ appended: 2, message_ids: ["msg_a", "msg_b"] }),
      );

      const result = await engram.store({
        conversationId: "conv_123",
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi!" },
        ],
      });

      expect(result).toEqual({ appended: 2, messageIds: ["msg_a", "msg_b"] });
    });

    it("maps toolName and toolCallId to snake_case", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({ appended: 1, message_ids: ["msg_c"] }),
      );

      await engram.store({
        conversationId: "conv_123",
        messages: [
          {
            role: "tool",
            content: "result",
            toolName: "deploy",
            toolCallId: "tc_1",
          },
        ],
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      const msg = body.params.arguments.messages[0];
      expect(msg.tool_name).toBe("deploy");
      expect(msg.tool_call_id).toBe("tc_1");
      expect(msg.toolName).toBeUndefined();
      expect(msg.toolCallId).toBeUndefined();
    });
  });

  describe("named vault secrets", () => {
    beforeEach(() => {
      engram = new Engram({
        apiKey: "engram_sk_live_test",
        vault: { encryptionKey: btoa("x".repeat(32)) },
      });
    });

    it("round-trips the exact text through an encrypted vault write", async () => {
      const name = "DEPLOY_TOKEN";
      const value = "\uFEFF  café\r\n";
      mockFetch.mockResolvedValueOnce(sseResponse({ stored: true, name }));
      await engram.vault.set(name, value);

      const { params } = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(params.name).toBe("vault_set");
      expect(params.arguments).toEqual({
        name, secret_type: "secret", encrypted_value: expect.any(String), iv: expect.any(String),
      });
      expect(params.arguments.encrypted_value).not.toContain("café");
      mockFetch.mockResolvedValueOnce(sseResponse(params.arguments));
      expect(await engram.vault.get(name)).toBe(value);
    });

    it("loads only selected values, reading each once even with aliases", async () => {
      const name = "staging.token";
      const value = "\uFEFFtest\nsecond line\n";
      mockFetch.mockResolvedValueOnce(sseResponse({ stored: true, name }));
      await engram.vault.set(name, value);
      const sealed = JSON.parse(mockFetch.mock.calls[0][1].body).params.arguments;
      mockFetch.mockResolvedValueOnce(sseResponse(sealed));
      const env = await engram.vault.environment({ TOKEN: name, API_TOKEN: name });
      expect(env).toEqual({ TOKEN: value, API_TOKEN: value });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(mockFetch.mock.calls[1][1].body).params).toEqual({
        name: "vault_get", arguments: { name },
      });
      mockFetch.mockResolvedValueOnce(sseResponse({ ...sealed, name: "wrong.name" }));
      await expect(engram.vault.environment({ TOKEN: name })).rejects.toThrow("different secret");
    });

    it("rejects invalid mappings before reading any secrets", async () => {
      for (const bad of [
        {}, { A: "valid", "bad-key": "secret" }, { A: "one", a: "two" }, { A: "!" },
        { NODE_OPTIONS: "key" }, { Path: "key" }, { ENGRAM_API_KEY: "key" },
        { engram_vault_key: "key" }, { TOKEN: "a".repeat(256) },
      ]) {
        await expect(engram.vault.environment(bad as Record<string, string>)).rejects.toMatchObject({ code: "vault_binding" });
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(["", "before\0after"])("refuses values invalid for the runner", async (value) => {
      mockFetch.mockResolvedValueOnce(sseResponse({ stored: true, name: "TOKEN" }));
      await engram.vault.set("TOKEN", value);
      const sealed = JSON.parse(mockFetch.mock.calls[0][1].body).params.arguments;
      mockFetch.mockResolvedValueOnce(sseResponse(sealed));
      await expect(engram.vault.environment({ TOKEN: "TOKEN" })).rejects.toMatchObject({ code: "vault_binding" });
    });

    it("answers for a name longer than any stored one without a request: get null, delete false", async () => {
      const long = "N".repeat(256);
      expect(await engram.vault.get(long)).toBeNull();
      expect(await engram.vault.delete(long)).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();

      // 255 is a name a secret can have: asked as before.
      const name = "N".repeat(255);
      mockFetch.mockResolvedValueOnce(sseResponse({ deleted: true, name }));
      expect(await engram.vault.delete(name)).toBe(true);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).params).toEqual({ name: "vault_delete", arguments: { name } });
    });

    it.each([{}, { stored: false }, { stored: true, name: "OTHER" }])(
      "requires confirmation for the requested name",
      async (receipt) => {
        mockFetch.mockResolvedValueOnce(sseResponse(receipt));
        await expect(engram.vault.set("DEPLOY_TOKEN", "sample")).rejects.toThrow("did not confirm");
      },
    );
  });

  describe("search", () => {
    it("searches and returns mapped results", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({
          results: [
            {
              chunk_id: "chk_1",
              conversation_id: "conv_1",
              chunk_text: "[user]: hello",
              score: 0.95,
              start_sequence: 1,
              end_sequence: 3,
            },
          ],
          total: 1,
        }),
      );

      const result = await engram.search({ query: "hello", limit: 5 });

      expect(result.total).toBe(1);
      expect(result.results[0].chunkId).toBe("chk_1");
      expect(result.results[0].conversationId).toBe("conv_1");
      expect(result.results[0].score).toBe(0.95);
      expect(result.results[0].chunkText).toBe("[user]: hello");
      expect(result.results[0].startSequence).toBe(1);
      expect(result.results[0].endSequence).toBe(3);
    });

    it("forwards snippetChars to the tool call", async () => {
      let capturedArgs: Record<string, unknown> | undefined;
      mockFetch.mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse((init as RequestInit).body as string);
        capturedArgs = body.params.arguments as Record<string, unknown>;
        return sseResponse({ results: [], total: 0 });
      });

      await engram.search({ query: "hello", snippetChars: 800 });

      expect(capturedArgs?.snippet_chars).toBe(800);
    });
  });

  describe("getConversation", () => {
    it("accepts a string shorthand", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({
          conversation: {
            id: "conv_1",
            organization_id: "org_1",
            title: "Test",
            agent_id: null,
            tags: [],
            metadata: {},
            message_count: 0,
            created_at: "2026-04-06",
            updated_at: "2026-04-06",
          },
          messages: [],
        }),
      );

      const result = await engram.getConversation("conv_1");
      expect(result.conversation.id).toBe("conv_1");
      // organization_id is intentionally not surfaced (internal account ID).
      expect("organizationId" in result.conversation).toBe(false);

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.params.arguments.conversation_id).toBe("conv_1");
    });

    it("accepts pagination params", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({
          conversation: {
            id: "conv_1",
            organization_id: "org_1",
            title: null,
            agent_id: null,
            tags: [],
            metadata: {},
            message_count: 50,
            created_at: "2026-04-06",
            updated_at: "2026-04-06",
          },
          messages: [],
        }),
      );

      await engram.getConversation({
        conversationId: "conv_1",
        messageLimit: 10,
        messageOffset: 20,
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.params.arguments.message_limit).toBe(10);
      expect(body.params.arguments.message_offset).toBe(20);
    });
  });

  describe("listConversations", () => {
    it("lists with defaults", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({ conversations: [], total: 0 }),
      );

      const result = await engram.listConversations();
      expect(result).toEqual({ conversations: [], total: 0 });
    });

    it("passes all filter params", async () => {
      mockFetch.mockResolvedValueOnce(
        sseResponse({ conversations: [], total: 0 }),
      );

      await engram.listConversations({
        limit: 5,
        offset: 10,
        agentId: "agent-1",
        tags: ["prod"],
        sort: "message_count",
        order: "asc",
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.params.arguments).toEqual({
        limit: 5,
        offset: 10,
        agent_id: "agent-1",
        tags: ["prod"],
        sort: "message_count",
        order: "asc",
      });
    });
  });

  describe("deleteConversation", () => {
    it("deletes and returns result", async () => {
      mockFetch.mockResolvedValueOnce(sseResponse({ deleted: true }));
      const result = await engram.deleteConversation("conv_123");
      expect(result).toEqual({ deleted: true });
    });
  });

  describe("error handling", () => {
    it("throws AuthenticationError on 401", async () => {
      mockFetch.mockResolvedValueOnce({
        status: 401,
        headers: new Headers(),
        text: () => Promise.resolve("Unauthorized"),
      });

      await expect(engram.createConversation()).rejects.toThrow(
        AuthenticationError,
      );
    });

    it("throws EngramError on server error response", async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse("Conversation not found"),
      );

      await expect(
        engram.getConversation("conv_nonexistent"),
      ).rejects.toThrow(EngramError);
    });

    it("throws on network error", async () => {
      mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

      await expect(engram.search({ query: "test" })).rejects.toThrow(
        "Network error",
      );
    });

    it("carries the server's code, words and status when the per-minute limit refuses a call", async () => {
      const refusal = {
        error: "rate_limit_exceeded",
        message: "Rate limit exceeded. 30 requests per minute allowed for free tier.",
        retry_after: 60,
      };
      mockFetch.mockResolvedValueOnce({
        status: 429,
        headers: new Headers(),
        text: () => Promise.resolve(JSON.stringify(refusal)),
      });

      const err = await engram.search({ query: "test" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngramError);
      expect(err).toMatchObject({ message: refusal.message, code: "rate_limit_exceeded", status: 429 });
    });

    it("names the code when a plain refusal has no message", async () => {
      mockFetch.mockResolvedValueOnce({
        status: 500,
        headers: new Headers(),
        text: () => Promise.resolve(JSON.stringify({ error: "internal_error" })),
      });

      const err = await engram.search({ query: "test" }).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: "internal_error", code: "internal_error", status: 500 });
    });

    it("still reads a JSON-RPC error's code and message", async () => {
      mockFetch.mockResolvedValueOnce({
        status: 400,
        headers: new Headers(),
        text: () =>
          Promise.resolve(
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } }),
          ),
      });

      const err = await engram.search({ query: "test" }).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: "Invalid params", code: "-32602", status: 400 });
    });
  });
});
