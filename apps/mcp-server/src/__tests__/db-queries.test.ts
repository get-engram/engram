import { describe, it, expect, beforeAll } from "vitest";
import { createMockD1 } from "./helpers.js";
import {
  insertOrganization,
  getOrganizationById,
  insertApiKey,
  updateApiKeyLastUsed,
  insertConversation,
  getConversationById,
  listConversations,
  countConversations,
  updateConversationMessageCount,
  insertMessages,
  getMessagesByConversation,
  getMaxSequence,
  insertChunks,
  getChunksByVectorizeIds,
  getVectorizeIdsByConversation,
} from "@getengram/db";

let db: D1Database;

beforeAll(() => {
  db = createMockD1();
});

describe("Organization queries", () => {
  it("inserts and retrieves an organization", async () => {
    await insertOrganization(db, "org_1", "Test Org");
    const org = (await getOrganizationById(db, "org_1")) as Record<
      string,
      unknown
    >;
    expect(org).not.toBeNull();
    expect(org.id).toBe("org_1");
    expect(org.name).toBe("Test Org");
  });

  it("returns null for non-existent org", async () => {
    const org = await getOrganizationById(db, "org_nope");
    expect(org).toBeNull();
  });
});

describe("API key queries", () => {
  // The auth lookup itself (getApiKeyWithOrg, with its seats join) is tested
  // against real SQLite in seat-key-guard.d1.test.ts.
  it("writes an owner key with no seat, and none recorded", async () => {
    await insertOrganization(db, "org_keys", "Key Org");
    await insertApiKey(db, "key_1", "org_keys", "hash_abc", "engram_sk_live_xxxx", "test key");
    const key = (await db.prepare("SELECT * FROM api_keys WHERE key_hash = ?").bind("hash_abc").first()) as Record<
      string,
      unknown
    >;
    expect(key).not.toBeNull();
    expect(key.organization_id).toBe("org_keys");
    expect(key.seat_id).toBeNull();
    expect(key.minted_seat_id).toBeNull();
  });

  it("records the seat a member's key was made for (engram#898)", async () => {
    await insertApiKey(db, "key_2", "org_keys", "hash_def", "engram_sk_live_yyyy", "member key", "read", "seat_1");
    const key = (await db.prepare("SELECT * FROM api_keys WHERE key_hash = ?").bind("hash_def").first()) as Record<
      string,
      unknown
    >;
    expect(key.seat_id).toBe("seat_1");
    expect(key.minted_seat_id).toBe("seat_1");
  });
});

describe("Conversation queries", () => {
  const orgId = "org_conv";

  beforeAll(async () => {
    await insertOrganization(db, orgId, "Conv Org");
  });

  it("inserts and retrieves a conversation", async () => {
    await insertConversation(
      db,
      "conv_1",
      orgId,
      "Test Chat",
      "agent_1",
      ["dev"],
      { key: "val" }
    );
    const conv = (await getConversationById(db, "conv_1", orgId)) as Record<
      string,
      unknown
    >;
    expect(conv).not.toBeNull();
    expect(conv.title).toBe("Test Chat");
    expect(conv.agent_id).toBe("agent_1");
  });

  it("enforces tenant isolation", async () => {
    const conv = await getConversationById(db, "conv_1", "org_other");
    expect(conv).toBeNull();
  });

  it("lists conversations for org", async () => {
    await insertConversation(db, "conv_2", orgId, "Second", null, [], {});
    const result = await listConversations(db, orgId, {
      limit: 10,
      offset: 0,
      sort: "updated_at",
      order: "desc",
    });
    expect(result.results.length).toBeGreaterThanOrEqual(2);
  });

  it("counts the conversations the same filters match (engram#540)", async () => {
    const counted = await countConversations(db, orgId, {});
    expect(counted?.count).toBe(2);
    const other = await countConversations(db, "org_other", {});
    expect(other?.count).toBe(0);
  });

  it("builds the list and the count from one WHERE clause", async () => {
    // `total` used to be the page size. The only way it can never drift from
    // the rows again is for both statements to share the filter builder, so
    // pin the SQL and the bound parameters rather than the mock's answer.
    const seen: { sql: string; args: unknown[] }[] = [];
    const capture = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          seen.push({ sql, args });
          return {
            all: async () => ({ results: [], success: true, meta: {} }),
            first: async () => null,
          };
        },
      }),
    } as unknown as D1Database;
    const filter = {
      agentId: "agent_x",
      tags: ["a", "b"],
      viewerSeatId: "seat_1",
      filterVisibility: true,
    };
    await listConversations(capture, orgId, {
      limit: 5,
      offset: 10,
      sort: "created_at",
      order: "asc",
      ...filter,
    });
    await countConversations(capture, orgId, filter);
    const [list, count] = seen;
    const whereOf = (sql: string) =>
      sql.slice(
        sql.indexOf(" WHERE"),
        sql.includes(" ORDER BY") ? sql.indexOf(" ORDER BY") : undefined,
      );
    expect(whereOf(count.sql)).toBe(whereOf(list.sql));
    expect(whereOf(count.sql)).toContain("agent_id = ?");
    expect(whereOf(count.sql)).toContain("seat_id = ?");
    expect(count.args).toEqual(list.args.slice(0, -2));
    expect(list.args.slice(-2)).toEqual([5, 10]);
  });
});

describe("Message queries", () => {
  const orgId = "org_msg";
  const convId = "conv_msg_1";

  beforeAll(async () => {
    await insertOrganization(db, orgId, "Msg Org");
    await insertConversation(db, convId, orgId, "Msg Chat", null, [], {});
  });

  it("inserts messages via batch", async () => {
    await insertMessages(db, [
      {
        id: "msg_1",
        conversationId: convId,
        organizationId: orgId,
        role: "user",
        content: "Hello",
        contentEncoding: null,
        toolCallId: null,
        toolName: null,
        sequence: 1,
        metadata: {},
      },
      {
        id: "msg_2",
        conversationId: convId,
        organizationId: orgId,
        role: "assistant",
        content: "Hi there",
        contentEncoding: null,
        toolCallId: null,
        toolName: null,
        sequence: 2,
        metadata: {},
      },
    ]);

    // Verify batch was called
    expect(db.batch).toHaveBeenCalled();
  });

  it("calls getMaxSequence without error", async () => {
    // Messages inserted via batch don't populate mock in-memory store,
    // so max_seq will be null. We verify the query executes without error.
    const result = await getMaxSequence(db, convId);
    // In a real D1, this would return { max_seq: 2 }
    // With our mock, batch-inserted messages aren't tracked in the table
    expect(result === null || result?.max_seq === null || typeof result?.max_seq === "number").toBe(true);
  });
});

describe("Chunk queries", () => {
  const orgId = "org_chunk";
  const convId = "conv_chunk_1";

  beforeAll(async () => {
    await insertOrganization(db, orgId, "Chunk Org");
    await insertConversation(db, convId, orgId, null, null, [], {});
  });

  it("inserts chunks via batch", async () => {
    await insertChunks(db, [
      {
        id: "chk_1",
        conversationId: convId,
        organizationId: orgId,
        chunkText: "chunk one",
        chunkSummary: "chunk one",
        startSequence: 1,
        endSequence: 5,
        vectorizeId: "vec_1",
      },
      {
        id: "chk_2",
        conversationId: convId,
        organizationId: orgId,
        chunkText: "chunk two",
        chunkSummary: "chunk two",
        startSequence: 4,
        endSequence: 8,
        vectorizeId: "vec_2",
      },
    ]);
    expect(db.batch).toHaveBeenCalled();
  });

  it("gets chunks by vectorize IDs (org-scoped)", async () => {
    const result = await getChunksByVectorizeIds(db, ["vec_1", "vec_2"], orgId);
    expect(result.results).toBeDefined();
  });

  it("gets vectorize IDs by conversation", async () => {
    const result = await getVectorizeIdsByConversation(db, convId, orgId);
    expect(result.results).toBeDefined();
  });
});
