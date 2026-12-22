import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { generateVaultKey, processContent, resolveContent } from "../vault.js";
import type { VaultConfig, VaultEntry } from "../vault.js";
import { Engram } from "../client.js";
import { AuthenticationError, EngramError } from "../errors.js";
import type { Message } from "../types.js";

interface Sealed {
  plaintext: string;
  token: string;
  entry: VaultEntry;
}

/** One secret through processContent: the whole value becomes one token. */
async function seal(plaintext: string, config: VaultConfig): Promise<Sealed> {
  const { content, vaultEntries } = await processContent(plaintext, config);
  expect(vaultEntries).toHaveLength(1);
  expect(content).toBe(`[VAULT:${vaultEntries[0].id}]`);
  return { plaintext, token: content, entry: vaultEntries[0] };
}

function flipFirstByte(b64: string): string {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  bytes[0] ^= 1;
  return btoa(String.fromCharCode(...bytes));
}

let sequence = 0;
function message(content: string): Message {
  sequence += 1;
  return {
    id: `msg_${sequence}`,
    conversationId: "conv_example",
    role: "user",
    content,
    toolCallId: null,
    toolName: null,
    sequence,
    metadata: {},
    createdAt: "2026-12-21 10:00:00",
  };
}

/** A tools/call answer as the server streams it. */
function rpc(result: Record<string, unknown>): Response {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
  return new Response(`event: message\ndata: ${body}`, { status: 200 });
}

function toolResult(text: string, isError = false): Response {
  return rpc({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
}

describe("generateVaultKey", () => {
  it("returns a base64 string", async () => {
    const key = await generateVaultKey();
    expect(typeof key).toBe("string");
    // Should be valid base64
    const bytes = Uint8Array.from(atob(key), (c) => c.charCodeAt(0));
    expect(bytes.length).toBe(32);
  });

  it("generates unique keys each time", async () => {
    const key1 = await generateVaultKey();
    const key2 = await generateVaultKey();
    expect(key1).not.toBe(key2);
  });
});

describe("processContent", () => {
  let config: VaultConfig;

  // Generate a key once for all tests in this suite
  const keyPromise = generateVaultKey();

  beforeAll(async () => {
    config = { encryptionKey: await keyPromise };
  });

  it("passes through content with no secrets", async () => {
    const result = await processContent("Hello, world!", config);
    expect(result.content).toBe("Hello, world!");
    expect(result.vaultEntries).toHaveLength(0);
  });

  it("detects and replaces an API key", async () => {
    const original = "Use key sk-abcdefghijklmnopqrstuvwxyz1234";
    const result = await processContent(original, config);

    expect(result.content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234");
    expect(result.content).toMatch(/\[VAULT:vlt_[A-Za-z0-9_-]+\]/);
    expect(result.vaultEntries).toHaveLength(1);
    expect(result.vaultEntries[0].secret_type).toBe("api_key");
    expect(result.vaultEntries[0].id).toMatch(/^vlt_/);
    expect(result.vaultEntries[0].encrypted_value).toBeTruthy();
    expect(result.vaultEntries[0].iv).toBeTruthy();
  });

  it("detects and replaces an SSN", async () => {
    const original = "My SSN is 123-45-6789";
    const result = await processContent(original, config);

    expect(result.content).not.toContain("123-45-6789");
    expect(result.content).toMatch(/\[VAULT:vlt_/);
    expect(result.vaultEntries).toHaveLength(1);
    expect(result.vaultEntries[0].secret_type).toBe("ssn");
  });

  it("detects and replaces a JWT", async () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const original = `Bearer ${jwt}`;
    const result = await processContent(original, config);

    expect(result.content).not.toContain(jwt);
    expect(result.vaultEntries.length).toBeGreaterThanOrEqual(1);
  });

  it("detects and replaces a connection string", async () => {
    const original = "Connect to postgres://admin:secret@db.example.com:5432/mydb";
    const result = await processContent(original, config);

    expect(result.content).not.toContain("postgres://");
    expect(result.vaultEntries).toHaveLength(1);
    expect(result.vaultEntries[0].secret_type).toBe("connection_string");
  });

  it("detects and replaces an email", async () => {
    const original = "Contact admin@example.com for help";
    const result = await processContent(original, config);

    expect(result.content).not.toContain("admin@example.com");
    expect(result.vaultEntries).toHaveLength(1);
    expect(result.vaultEntries[0].secret_type).toBe("email");
  });

  it("handles multiple secrets in one message", async () => {
    const original =
      "Key sk-abcdefghijklmnopqrstuvwxyz1234 and SSN 123-45-6789";
    const result = await processContent(original, config);

    expect(result.content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234");
    expect(result.content).not.toContain("123-45-6789");
    expect(result.vaultEntries).toHaveLength(2);
  });

  it("generates unique vault IDs per secret", async () => {
    const original =
      "Key sk-abcdefghijklmnopqrstuvwxyz1234 and SSN 123-45-6789";
    const result = await processContent(original, config);

    const ids = result.vaultEntries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("vault tokens in content match entry IDs", async () => {
    const original = "Key sk-abcdefghijklmnopqrstuvwxyz1234";
    const result = await processContent(original, config);

    const tokenMatch = result.content.match(
      /\[VAULT:(vlt_[A-Za-z0-9_-]+)\]/
    );
    expect(tokenMatch).not.toBeNull();
    expect(tokenMatch![1]).toBe(result.vaultEntries[0].id);
  });
});

describe("resolveContent", () => {
  let config: VaultConfig;
  const keyPromise = generateVaultKey();

  beforeAll(async () => {
    config = { encryptionKey: await keyPromise };
  });

  it("passes through content with no vault tokens", async () => {
    const result = await resolveContent("Hello world", [], config);
    expect(result).toBe("Hello world");
  });

  it("round-trips: process then resolve returns original", async () => {
    const original = "My API key is sk-abcdefghijklmnopqrstuvwxyz1234 okay";
    const processed = await processContent(original, config);
    const resolved = await resolveContent(
      processed.content,
      processed.vaultEntries,
      config
    );

    expect(resolved).toBe(original);
  });

  it("round-trips multiple secrets", async () => {
    const original =
      "Key sk-abcdefghijklmnopqrstuvwxyz1234 and SSN 123-45-6789 and email admin@example.com";
    const processed = await processContent(original, config);
    const resolved = await resolveContent(
      processed.content,
      processed.vaultEntries,
      config
    );

    expect(resolved).toBe(original);
  });

  it("leaves unresolved vault tokens as-is", async () => {
    const content = "Secret is [VAULT:vlt_unknown123456789ab]";
    const resolved = await resolveContent(content, [], config);
    expect(resolved).toBe(content);
  });

  it("leaves every token in place when no entry decrypts with this key", async () => {
    const original = "Key sk-abcdefghijklmnopqrstuvwxyz1234";
    const processed = await processContent(original, config);

    const wrongKey = await generateVaultKey();
    const wrongConfig = { encryptionKey: wrongKey };

    await expect(
      resolveContent(processed.content, processed.vaultEntries, wrongConfig)
    ).resolves.toBe(processed.content);
  });

  it("resolves the entries it can decrypt and leaves the other tokens", async () => {
    const mine = await seal("sk-abcdefghijklmnopqrstuvwxyz1234", config);
    const alsoMine = await seal("ops@example.com", config);
    // A teammate's entry in a shared conversation: right shape, other key.
    const theirs = await seal("teammate@example.com", {
      encryptionKey: await generateVaultKey(),
    });
    const tampered = await seal("123-45-6789", config);
    const badIv = await seal("admin@example.edu", config);
    const notBase64Iv = await seal("billing@example.test", config);
    const missing = "[VAULT:vlt_NotStoredAnywhere000000]";

    const content = [
      mine.token,
      theirs.token,
      tampered.token,
      badIv.token,
      notBase64Iv.token,
      missing,
      alsoMine.token,
    ].join(" | ");
    const entries = [
      mine.entry,
      theirs.entry,
      { ...tampered.entry, encrypted_value: flipFirstByte(tampered.entry.encrypted_value) },
      { ...badIv.entry, iv: btoa("sixteen byte iv!") },
      { ...notBase64Iv.entry, iv: "not base64!" },
      alsoMine.entry,
    ];

    await expect(resolveContent(content, entries, config)).resolves.toBe(
      [
        mine.plaintext,
        theirs.token,
        tampered.token,
        badIv.token,
        notBase64Iv.token,
        missing,
        alsoMine.plaintext,
      ].join(" | ")
    );
  });

  it("uses the first entry that decrypts when an id comes twice", async () => {
    const first = await seal("first@example.com", config);
    const second = await seal("second@example.com", config);
    const foreign = await seal("other@example.com", {
      encryptionKey: await generateVaultKey(),
    });
    const id = first.entry.id;

    const resolved = await resolveContent(
      `${first.token} and ${first.token}`,
      [
        { ...foreign.entry, id },
        { ...first.entry, id },
        { ...second.entry, id },
      ],
      config
    );
    expect(resolved).toBe(`${first.plaintext} and ${first.plaintext}`);
  });

  it("still rejects a key that isn't 32 bytes when there are entries", async () => {
    const mine = await seal("ops@example.com", config);
    await expect(
      resolveContent(mine.token, [mine.entry], { encryptionKey: btoa("short") })
    ).rejects.toThrow("32 bytes");
  });
});

describe("Engram.resolveSecrets", () => {
  let config: VaultConfig;
  let engram: Engram;
  /** 120 distinct secrets, each sealed on its own, in a fixed order. */
  let sealed: Sealed[];
  /** Every resolve_vault call's vault_ids, in call order. */
  let calls: string[][];
  /** What the fake server holds, as resolve_vault returns it. */
  let stored: VaultEntry[];
  /** Replaces the answer to the call with this index (0-based). */
  let override: { index: number; respond: () => Response } | null;

  beforeAll(async () => {
    config = { encryptionKey: await generateVaultKey() };
    sealed = [];
    for (let i = 0; i < 120; i++) {
      sealed.push(await seal(`user${i}@example.com`, config));
    }
  });

  beforeEach(() => {
    engram = new Engram({
      apiKey: "engram_sk_live_test",
      baseUrl: "https://engram.example.test",
      vault: config,
    });
    calls = [];
    stored = sealed.map((s) => s.entry);
    override = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const { params } = JSON.parse(init.body as string);
        const ids: string[] = params.arguments.vault_ids;
        calls.push(ids);
        if (override && override.index === calls.length - 1) {
          return override.respond();
        }
        // The server's schema refuses more than 50 ids (or none) outright.
        if (params.name !== "resolve_vault" || ids.length < 1 || ids.length > 50) {
          return toolResult("Input validation error: Invalid arguments for tool resolve_vault", true);
        }
        const entries = stored
          .filter((e) => ids.includes(e.id))
          .map((e) => ({ ...e, conversation_id: "conv_example", created_at: "2026-12-21 10:00:00" }));
        return toolResult(JSON.stringify({ entries, total: entries.length }));
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("with 120 tokens makes three resolve_vault calls and resolves all of them", async () => {
    const t = sealed.map((s) => s.token);
    const p = sealed.map((s) => s.plaintext);
    const messages = [
      message(t.slice(0, 60).join(" ")),
      // Repeats: a token from the first message, one from this message,
      // and the same token twice in a row.
      message(`${t[0]} again, then ${t.slice(60).join(" ")} and ${t[75]}`),
      message("nothing to resolve here"),
      message(`${t[119]}${t[119]}`),
    ];

    const resolved = await engram.resolveSecrets(messages);

    expect(calls.map((ids) => ids.length)).toEqual([50, 50, 20]);
    // Each distinct id once, in the order it first appears.
    expect(calls.flat()).toEqual(sealed.map((s) => s.entry.id));
    expect(resolved.map((m) => m.content)).toEqual([
      p.slice(0, 60).join(" "),
      `${p[0]} again, then ${p.slice(60).join(" ")} and ${p[75]}`,
      "nothing to resolve here",
      `${p[119]}${p[119]}`,
    ]);
    // Everything but the content is passed through.
    expect(resolved[1]).toEqual({ ...messages[1], content: resolved[1].content });
  });

  it("sends 50 ids in one call and 51 in two", async () => {
    const fifty = sealed.slice(0, 50);
    await engram.resolveSecrets([message(fifty.map((s) => s.token).join(" "))]);
    expect(calls.map((ids) => ids.length)).toEqual([50]);

    calls = [];
    const fiftyOne = sealed.slice(0, 51);
    const [resolved] = await engram.resolveSecrets([
      message(fiftyOne.map((s) => s.token).join(" ")),
    ]);
    expect(calls.map((ids) => ids.length)).toEqual([50, 1]);
    expect(resolved.content).toBe(fiftyOne.map((s) => s.plaintext).join(" "));
  });

  it("keeps the first entry that decrypts when two calls answer the same id", async () => {
    const fiftyOne = sealed.slice(0, 51);
    // The second call also answers the first token's id, carrying another
    // secret's ciphertext. Requests never repeat an id; answers might.
    override = {
      index: 1,
      respond: () =>
        toolResult(
          JSON.stringify({
            entries: [fiftyOne[50].entry, { ...sealed[60].entry, id: fiftyOne[0].entry.id }],
            total: 2,
          })
        ),
    };

    const [resolved] = await engram.resolveSecrets([
      message(fiftyOne.map((s) => s.token).join(" ")),
    ]);

    expect(calls.map((ids) => ids.length)).toEqual([50, 1]);
    expect(resolved.content).toBe(fiftyOne.map((s) => s.plaintext).join(" "));
  });

  it("leaves tokens whose entries are missing or under another key, and resolves the rest", async () => {
    const theirs = await seal("teammate@example.com", {
      encryptionKey: await generateVaultKey(),
    });
    stored.push(theirs.entry);
    const missing = "[VAULT:vlt_NotStoredAnywhere000000]";
    const mine = sealed.slice(0, 3);

    const [resolved] = await engram.resolveSecrets([
      message(`${mine[0].token} ${theirs.token} ${missing} ${mine[1].token} ${mine[2].token}`),
    ]);

    expect(resolved.content).toBe(
      `${mine[0].plaintext} ${theirs.token} ${missing} ${mine[1].plaintext} ${mine[2].plaintext}`
    );
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a network error", (): Response => { throw new TypeError("fetch failed"); }, /Network error/],
    ["a 401", () => new Response("Unauthorized", { status: 401 }), AuthenticationError],
    ["a 403", () => new Response("Forbidden", { status: 403 }), AuthenticationError],
    ["a 503 page", () => new Response("<html>Service Unavailable</html>", { status: 503 }), /Unexpected response format/],
    ["a 500 with a JSON body", () => new Response(JSON.stringify({ error: "internal_error" }), { status: 500 }), EngramError],
    ["a tool error", () => toolResult(JSON.stringify({ error: "internal_error" }), true), /internal_error/],
    ["an answer without entries", () => toolResult(JSON.stringify({ total: 0 })), /no entries list/],
    ["an answer with entries: null", () => toolResult(JSON.stringify({ entries: null, total: 0 })), /no entries list/],
    ["an empty tool result", () => rpc({ content: [] }), /no entries list/],
    ["an answer that isn't JSON", () => toolResult("upstream timed out"), /not JSON/],
    ["an entry without an iv", () => toolResult(JSON.stringify({ entries: [{ id: "vlt_x", encrypted_value: "AAAA" }], total: 1 })), /lacks id, encrypted_value or iv/],
    ["an entry without an id", () => toolResult(JSON.stringify({ entries: [{ encrypted_value: "AAAA", iv: "AAAA" }], total: 1 })), /lacks id, encrypted_value or iv/],
    ["an entry without encrypted_value", () => toolResult(JSON.stringify({ entries: [{ id: "vlt_x", iv: "AAAA" }], total: 1 })), /lacks id, encrypted_value or iv/],
    ["an entry whose id is a number", () => toolResult(JSON.stringify({ entries: [{ id: 7, encrypted_value: "AAAA", iv: "AAAA" }], total: 1 })), /lacks id, encrypted_value or iv/],
    ["a good entry, then one without encrypted_value", () => toolResult(JSON.stringify({ entries: [{ id: "vlt_ok", encrypted_value: "AAAA", iv: "AAAA" }, { id: "vlt_x", iv: "AAAA" }], total: 2 })), /lacks id, encrypted_value or iv/],
    ["the per-minute rate limit", () => new Response(JSON.stringify({ error: "rate_limit_exceeded", message: "Rate limit exceeded. 30 requests per minute allowed for free tier.", retry_after: 60 }), { status: 429 }), /Rate limit exceeded\. 30 requests per minute/],
  ] as const)("rejects when a call fails with %s, and stops there", async (_label, respond, error) => {
    override = { index: 1, respond };
    const messages = [message(sealed.map((s) => s.token).join(" "))];

    await expect(engram.resolveSecrets(messages)).rejects.toThrow(error);
    // The first call succeeded; nothing partial came back, and the third
    // chunk was never requested.
    expect(calls.map((ids) => ids.length)).toEqual([50, 50]);
  });

  it("doesn't send ids longer than 64 characters, and leaves their tokens", async () => {
    const id64 = `vlt_${"a".repeat(60)}`;
    const id65 = `vlt_${"b".repeat(61)}`;
    const content = `[VAULT:${id65}] ${sealed[0].token} [VAULT:${id64}]`;

    const [resolved] = await engram.resolveSecrets([message(content)]);

    expect(calls).toEqual([[sealed[0].entry.id, id64]]);
    expect(resolved.content).toBe(`[VAULT:${id65}] ${sealed[0].plaintext} [VAULT:${id64}]`);

    // Only over-long tokens: nothing to ask, so no call at all.
    calls = [];
    const onlyLong = [message(`[VAULT:${id65}]`)];
    await expect(engram.resolveSecrets(onlyLong)).resolves.toBe(onlyLong);
    expect(calls).toEqual([]);
  });

  it("passes a message without content through, as get_conversation sends when bodies are hidden", async () => {
    const hidden = { ...message(""), content: undefined as unknown as string };
    const [resolved, untouched] = await engram.resolveSecrets([
      message(sealed[0].token),
      hidden,
    ]);
    expect(resolved.content).toBe(sealed[0].plaintext);
    expect(untouched).toEqual(hidden);
  });

  it("returns the same messages without a call when there are no tokens", async () => {
    const messages = [message("plain text"), message("[VAULT:not_an_entry_id]")];
    await expect(engram.resolveSecrets(messages)).resolves.toBe(messages);
    expect(calls).toEqual([]);
  });

  it("rejects a key that isn't 32 bytes once entries come back", async () => {
    const broken = new Engram({
      apiKey: "engram_sk_live_test",
      baseUrl: "https://engram.example.test",
      vault: { encryptionKey: btoa("short") },
    });
    await expect(
      broken.resolveSecrets([message(sealed[0].token)])
    ).rejects.toThrow("32 bytes");
  });
});

describe("key validation", () => {
  it("rejects keys that are not 32 bytes", async () => {
    const shortKey = btoa("tooshort");
    const config = { encryptionKey: shortKey };

    await expect(
      processContent("sk-abcdefghijklmnopqrstuvwxyz1234", config)
    ).rejects.toThrow("32 bytes");
  });
});
