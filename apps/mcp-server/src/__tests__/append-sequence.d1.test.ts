import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { Miniflare } from "miniflare";
import { insertConversation } from "@getengram/db";
import { appendMessages } from "../services/conversation.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * engram#905, against real SQLite and R2 with the real migrations.
 *
 * An append read the conversation's highest sequence, then wrote its
 * messages numbered from there. Two appends to one conversation at the same
 * moment both read the same number, so both stored the same sequence. A
 * search chunk's id is derived from its sequences, so the later append's
 * chunk replaced the earlier one's in D1, Vectorize and R2. The earlier
 * message stayed stored, but search no longer found it.
 *
 * Now SQLite numbers each message as its INSERT commits, and the append
 * chunks with the numbers it got back.
 */

/** One line per plan step, as EXPLAIN QUERY PLAN prints them. */
async function planOf(db: D1Database, sql: string): Promise<string[]> {
  const params = (sql.match(/\?/g) ?? []).map(() => "x");
  const { results } = await db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail);
}

/** `db`, recording the SQL of every statement prepared on it. */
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
 * Planner statistics for a large messages table in which the other indexes
 * look like better seeks than idx_messages_conv_seq. Illustrative, not
 * measured. Written into sqlite_stat1 the way ANALYZE would.
 */
const LARGE_TABLE_STATS: Array<[table: string, index: string | null, stat: string]> = [
  ["messages", null, "10000000"],
  ["messages", "sqlite_autoindex_messages_1", "10000000 1"],
  ["messages", "idx_messages_conv_seq", "10000000 20000 2"],
  ["messages", "idx_messages_org", "10000000 2"],
  ["messages", "idx_messages_created", "10000000 1"],
];

async function withStats(db: D1Database): Promise<void> {
  await db.prepare("ANALYZE").run(); // creates sqlite_stat1
  await db.batch([
    db.prepare("DELETE FROM sqlite_stat1"),
    ...LARGE_TABLE_STATS.map(([table, index, stat]) =>
      db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)").bind(table, index, stat),
    ),
  ]);
  await db.prepare("ANALYZE sqlite_schema").run(); // the planner reloads them
}

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];

describe("appends to one conversation at the same moment, against real SQLite and R2", () => {
  let mf: Miniflare;
  let db: D1Database;
  let busy: D1Database;
  let content: R2Bucket;
  let chunks: R2Bucket;
  let seq = 0;
  const upserted: string[] = [];
  const vectorize = {
    upsert: vi.fn(async (vectors: Array<{ id: string }>) => {
      upserted.push(...vectors.map((v) => v.id));
      return { mutationId: "m" };
    }),
    deleteByIds: vi.fn(async () => ({ mutationId: "m" })),
    query: vi.fn(async () => ({ matches: [], count: 0 })),
    getByIds: vi.fn(async () => []),
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "append-sequence", BUSY: "append-sequence-busy" },
      r2Buckets: { CONTENT: "append-sequence-content", CHUNKS: "append-sequence-chunks" },
    });
    db = await mf.getD1Database("DB");
    busy = await mf.getD1Database("BUSY");
    content = (await mf.getR2Bucket("CONTENT")) as unknown as R2Bucket;
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    await applyAllMigrations(db);
    await applyAllMigrations(busy);
    await withStats(busy);
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(() => {
    upserted.length = 0;
    for (const f of Object.values(vectorize)) f.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const env = (database: D1Database = db) =>
    ({
      ...createMockEnv(database),
      CONTENT: content,
      CHUNKS: chunks,
      AI: {
        async run(_model: string, input: { text: string[] }) {
          return { data: input.text.map(() => Array(768).fill(0.01)) };
        },
      },
      VECTORIZE: vectorize,
    }) as unknown as Env;

  async function conversation(): Promise<{ org: string; conv: string }> {
    const n = ++seq;
    const org = `org_as${n}`;
    const conv = `conv_as${n}`;
    await db.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(org, org).run();
    await insertConversation(db, conv, org, `title ${conv}`, null, [], {});
    return { org, conv };
  }

  const stored = async (conv: string) =>
    (
      await db
        .prepare("SELECT id, sequence FROM messages WHERE conversation_id = ? ORDER BY sequence, rowid")
        .bind(conv)
        .all<{ id: string; sequence: number }>()
    ).results;

  const chunkRows = async (conv: string) =>
    (
      await db
        .prepare(
          "SELECT id, chunk_text, start_sequence, end_sequence FROM conversation_chunks WHERE conversation_id = ? ORDER BY start_sequence",
        )
        .bind(conv)
        .all<{ id: string; chunk_text: string; start_sequence: number; end_sequence: number }>()
    ).results;

  const r2ChunkKeys = async (conv: string) =>
    (await chunks.list({ prefix: `${conv}/` })).objects.map((o) => o.key).sort();

  it("appends sent together get different sequences, and each message keeps its own search chunk", async () => {
    const { org, conv } = await conversation();
    const returned = await Promise.all(
      WORDS.slice(0, 6).map((word) =>
        appendMessages(env(), org, conv, [{ role: "user", content: `A note about ${word}.` }]),
      ),
    );

    const rows = await stored(conv);
    expect(rows.map((r) => r.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    // Each caller is told the sequence its message was stored with.
    const sequenceOf = new Map(rows.map((r) => [r.id, r.sequence]));
    for (const [message] of returned) expect(message.sequence).toBe(sequenceOf.get(message.id));

    const found = await chunkRows(conv);
    expect(found).toHaveLength(6);
    for (const [i, word] of WORDS.slice(0, 6).entries()) {
      const message = returned[i][0];
      const mine = found.filter((c) => c.chunk_text.includes(word));
      expect(mine, word).toHaveLength(1);
      expect(mine[0], word).toMatchObject({ start_sequence: message.sequence, end_sequence: message.sequence });
    }
    expect(new Set(upserted).size).toBe(6);
    expect(upserted.sort()).toEqual(found.map((c) => c.id).sort());
    expect(await r2ChunkKeys(conv)).toEqual(found.map((c) => `${conv}/${c.id}`).sort());
  });

  it("multi-message appends sent together each get an unbroken run, and their chunks stay apart", async () => {
    const { org, conv } = await conversation();
    const [first, second] = await Promise.all([
      appendMessages(env(), org, conv, [
        { role: "user", content: "Question about alpha." },
        { role: "assistant", content: "Answer about alpha." },
        { role: "user", content: "Follow-up about alpha." },
      ]),
      appendMessages(env(), org, conv, [
        { role: "user", content: "Question about bravo." },
        { role: "assistant", content: "Answer about bravo." },
        { role: "user", content: "Follow-up about bravo." },
      ]),
    ]);

    expect((await stored(conv)).map((r) => r.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const run of [first, second]) {
      const s = run.map((m) => m.sequence);
      expect(s).toEqual([s[0], s[0] + 1, s[0] + 2]);
    }
    const found = await chunkRows(conv);
    for (const [word, run] of [["alpha", first], ["bravo", second]] as const) {
      const mine = found.filter((c) => c.chunk_text.includes(word));
      expect(mine.length, word).toBeGreaterThan(0);
      for (const c of mine) {
        expect(c.start_sequence, word).toBeGreaterThanOrEqual(run[0].sequence);
        expect(c.end_sequence, word).toBeLessThanOrEqual(run[2].sequence);
        expect(c.chunk_text, word).not.toContain(word === "alpha" ? "bravo" : "alpha");
      }
    }
    expect(new Set(found.map((c) => c.id)).size).toBe(found.length);
  });

  it("numbers an append's messages in the order given, after those already stored", async () => {
    const { org, conv } = await conversation();
    const a = await appendMessages(env(), org, conv, [
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ]);
    const b = await appendMessages(env(), org, conv, [
      { role: "assistant", content: "four" },
      { role: "user", content: "five" },
    ]);
    expect(a.map((m) => m.sequence)).toEqual([1, 2, 3]);
    expect(b.map((m) => m.sequence)).toEqual([4, 5]);
    expect((await stored(conv)).map((r) => [r.id, r.sequence])).toEqual(
      [...a, ...b].map((m) => [m.id, m.sequence]),
    );
    expect(
      (await db.prepare("SELECT message_count FROM conversations WHERE id = ?").bind(conv).first<{ message_count: number }>())
        ?.message_count,
    ).toBe(5);
  });

  it("finds the highest sequence through idx_messages_conv_seq, with and without planner statistics", async () => {
    const { org, conv } = await conversation();
    const rec = recording(db);
    await appendMessages(env(rec.db), org, conv, [{ role: "user", content: "planned" }]);
    const inserts = [...new Set(rec.sql)].filter((q) => /^\s*INSERT INTO messages\b/.test(q));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatch(/RETURNING sequence\s*$/);

    for (const [name, planner] of [
      ["without statistics", db],
      ["with statistics that favour the other indexes", busy],
    ] as const) {
      const plan = await planOf(planner, inserts[0]);
      const label = `${name}\n${plan.join("\n")}`;
      expect(plan, label).toContain("SEARCH messages USING COVERING INDEX idx_messages_conv_seq (conversation_id=?)");
      expect(plan.filter((line) => /\bSCAN messages\b/.test(line)), label).toEqual([]);
    }
  });
});
