import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_SEARCH_QUERY_CHARS } from "@getengram/shared";
import { audit, AUDIT_STRING_MAX, AUDIT_VALUE_JSON_MAX, clipAuditString } from "../services/audit.js";
import { createMcpServer } from "../mcp/server.js";
import { createMockEnv } from "./helpers.js";
import type { AuthContext, Env } from "../types.js";

// Regression coverage for the "unawaited audit() gets killed by the Workers
// runtime" bug: production showed 0 'search' audit rows ever recorded and
// only 4 'messages.append' despite hundreds of real calls, while
// 'conversation.read'/'conversation.list' (whose handlers await other work
// first) mostly survived — a stateless /mcp transport with no ctx.waitUntil
// wiring simply tears down fire-and-forget writes once the response is
// returned. audit() must be a real awaitable that callers block on.

function fakeDb(run: () => Promise<unknown>) {
  return {
    prepare: () => ({
      bind: () => ({ run }),
    }),
  } as unknown as D1Database;
}

describe("audit()", () => {
  it("does not resolve until the underlying D1 write completes", async () => {
    let resolveWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    let wrote = false;
    const db = fakeDb(async () => {
      await writeStarted;
      wrote = true;
      return { results: [], success: true, meta: {} };
    });

    const auditPromise = audit(db, "org_1", null, "search");

    // Let pending microtasks flush; the write hasn't been unblocked yet, so
    // audit() must still be pending — this is what "await audit(...)"
    // callers now correctly depend on.
    await Promise.resolve();
    await Promise.resolve();
    expect(wrote).toBe(false);

    resolveWrite();
    await auditPromise;
    expect(wrote).toBe(true);
  });

  it("never throws, even when the underlying write fails", async () => {
    const db = fakeDb(async () => {
      throw new Error("D1 write failed");
    });

    await expect(
      audit(db, "org_1", null, "search"),
    ).resolves.toBeUndefined();
  });
});

/**
 * A database that finds nothing on every read and keeps each audit row it
 * is asked to write, as bound.
 */
function recordingDb() {
  const rows: Array<{ action: unknown; resourceId: unknown; metadata: Record<string, unknown> }> = [];
  const db = {
    prepare: (sql: string) => {
      const statement = {
        bind: (...args: unknown[]) => {
          if (/INSERT INTO audit_log/i.test(sql)) {
            rows.push({ action: args[3], resourceId: args[5], metadata: JSON.parse(args[6] as string) });
          }
          return statement;
        },
        first: async () => null,
        all: async () => ({ results: [], success: true, meta: {} }),
        run: async () => ({ results: [], success: true, meta: { changes: 1 } }),
      };
      return statement;
    },
    batch: async () => [],
  } as unknown as D1Database;
  return { db, rows };
}

// Several values an audit row holds are chosen by the caller: an id in a
// tool argument or a REST path, a Vault name. They used to be written whole.
describe("what an audit row keeps", () => {
  it("clips resource_id to AUDIT_STRING_MAX characters", async () => {
    expect(AUDIT_STRING_MAX).toBe(4_096);
    const { db, rows } = recordingDb();
    const id = "c".repeat(10_000);
    await audit(db, "org_1", null, "conversation.read", "conversation", id);
    expect(rows).toHaveLength(1);
    expect(rows[0].resourceId).toBe(id.slice(0, AUDIT_STRING_MAX));
  });

  it("clips every top-level string in metadata, and keeps every other value as it was", async () => {
    const { db, rows } = recordingDb();
    await audit(db, "org_1", "key_1", "key.create", "api_key", "key_2", {
      name: "n".repeat(5_000),
      to: "t".repeat(AUDIT_STRING_MAX + 1),
      prefix: "engram_sk_live_abcd",
      scopes: ["read", "write"],
      count: 3,
      found: false,
      seat_id: null,
    });
    expect(rows[0].metadata).toEqual({
      name: "n".repeat(AUDIT_STRING_MAX),
      to: "t".repeat(AUDIT_STRING_MAX),
      prefix: "engram_sk_live_abcd",
      scopes: ["read", "write"],
      count: 3,
      found: false,
      seat_id: null,
    });
  });

  it("bounds arrays and objects too: one over AUDIT_VALUE_JSON_MAX as JSON becomes a note of its type and size", async () => {
    expect(AUDIT_VALUE_JSON_MAX).toBe(32_768);
    const { db, rows } = recordingDb();
    // What POST /api/keys took as a key name: about 1.9 MB as JSON.
    const bytes = new Array(950_000).fill(0);
    const wide = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, i]));
    // As many generated chunk ids as one reindex window can keep.
    const kept = Array.from({ length: 520 }, (_, i) => `chk_conv_${"x".repeat(16)}_${i}_${i}_0`);
    expect(JSON.stringify(kept).length).toBeLessThan(AUDIT_VALUE_JSON_MAX);

    await audit(db, "org_1", "key_1", "key.create", "api_key", "key_2", {
      name: bytes,
      settings: wide,
      kept_chunks: kept,
      scopes: ["read"],
    });
    expect(rows[0].metadata).toEqual({
      name: { clipped: true, type: "array", chars: JSON.stringify(bytes).length },
      settings: { clipped: true, type: "object", chars: JSON.stringify(wide).length },
      kept_chunks: kept,
      scopes: ["read"],
    });
    expect(JSON.stringify(rows[0].metadata).length).toBeLessThan(AUDIT_VALUE_JSON_MAX);
  });

  it("keeps an array whose JSON is exactly AUDIT_VALUE_JSON_MAX, and notes one a character longer", async () => {
    const { db, rows } = recordingDb();
    const at = ["a".repeat(AUDIT_VALUE_JSON_MAX - 4)];
    const over = ["a".repeat(AUDIT_VALUE_JSON_MAX - 3)];
    expect(JSON.stringify(at)).toHaveLength(AUDIT_VALUE_JSON_MAX);
    await audit(db, "org_1", null, "search", undefined, undefined, { at, over });
    expect(rows[0].metadata).toEqual({ at, over: { clipped: true, type: "array", chars: AUDIT_VALUE_JSON_MAX + 1 } });
  });

  it("never throws on a value JSON can't write, and notes it", async () => {
    const { db, rows } = recordingDb();
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    await expect(
      audit(db, "org_1", null, "search", undefined, undefined, { loop, big: [10n] }),
    ).resolves.toBeUndefined();
    expect(rows[0].metadata).toEqual({
      loop: { clipped: true, type: "object", chars: null },
      big: { clipped: true, type: "array", chars: null },
    });
  });

  it("stores a resource_id that isn't a string as bounded text, never as a blob", async () => {
    const { db, rows } = recordingDb();
    const bytes = new Array(10_000).fill(0);
    await audit(db, "org_1", null, "conversation.read", "conversation", bytes as unknown as string);
    await audit(db, "org_1", null, "conversation.read", "conversation", 42 as unknown as string);
    await audit(db, "org_1", null, "conversation.read", "conversation");
    expect(rows.map((r) => r.resourceId)).toEqual([JSON.stringify(bytes).slice(0, AUDIT_STRING_MAX), "42", null]);
  });

  it("keeps a search query of the longest accepted length whole", async () => {
    // Every search surface refuses a longer query, so search rows are unchanged.
    expect(AUDIT_STRING_MAX).toBeGreaterThanOrEqual(MAX_SEARCH_QUERY_CHARS);
    const { db, rows } = recordingDb();
    const query = "q".repeat(MAX_SEARCH_QUERY_CHARS);
    await audit(db, "org_1", "key_1", "search", undefined, undefined, { query, results: 0 });
    expect(rows[0].metadata).toEqual({ query, results: 0 });
    expect(rows[0].resourceId).toBeNull();
  });

  it("never cuts a surrogate pair in half", async () => {
    // U+1F600 is two UTF-16 code units. Across the limit it is left out whole;
    // ending exactly at the limit it is kept.
    const across = `${"a".repeat(AUDIT_STRING_MAX - 1)}\u{1F600}tail`;
    const within = `${"a".repeat(AUDIT_STRING_MAX - 2)}\u{1F600}tail`;
    expect(clipAuditString(across)).toBe("a".repeat(AUDIT_STRING_MAX - 1));
    expect(clipAuditString(within)).toBe(`${"a".repeat(AUDIT_STRING_MAX - 2)}\u{1F600}`);

    const { db, rows } = recordingDb();
    await audit(db, "org_1", "key_1", "vault.get", "named_secret", across, { name: across });
    expect(rows[0].resourceId).toBe("a".repeat(AUDIT_STRING_MAX - 1));
    expect(rows[0].metadata.name).toBe("a".repeat(AUDIT_STRING_MAX - 1));
  });

  it("writes a bounded row for get_conversation with a 100,000-character id", async () => {
    const { db, rows } = recordingDb();
    const auth: AuthContext = {
      organizationId: "org_1",
      apiKeyId: "key_1",
      tier: "pro",
      scopes: ["read", "write", "search", "delete"],
    };
    const server = createMcpServer(createMockEnv(db) as unknown as Env, auth);
    const client = new Client({ name: "audit-test", version: "1.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const id = "c".repeat(100_000);
      const result = await client.callTool({ name: "get_conversation", arguments: { conversation_id: id } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Conversation not found");
      expect(rows).toEqual([
        { action: "conversation.read", resourceId: id.slice(0, AUDIT_STRING_MAX), metadata: {} },
      ]);
    } finally {
      await client.close();
    }
  });
});
