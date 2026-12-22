import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_SEARCH_QUERY_CHARS } from "@getengram/shared";
import { audit, AUDIT_STRING_MAX, clipAuditString } from "../services/audit.js";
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
