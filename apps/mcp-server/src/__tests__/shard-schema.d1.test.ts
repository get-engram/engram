import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";

/**
 * engram#394: a shard holds the per-organization tables exactly as the main
 * database has them, less the foreign keys to organizations (whose rows are
 * not in a shard). When a main migration changes one of these tables, this
 * fails until packages/db/shard-migrations has the same change.
 */
const PER_ORG_TABLES = [
  "conversations",
  "messages",
  "conversation_chunks",
  "chunks_fts_v2",
  "conversation_tags",
  "message_revisions",
  "reindex_kept",
  "secrets_vault",
];

describe("shard schema (engram#394)", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "shard-schema-main", SHARD_A: "shard-schema-shard" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    await applyAllMigrations(main);
    await applyShardMigrations(shard);
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  const all = async <T>(db: D1Database, sql: string) => (await db.prepare(sql).all<T>()).results ?? [];

  /** Columns, indexes (with their columns and partial filters) and foreign keys of one table. */
  async function shape(db: D1Database, table: string) {
    const columns = await all(db, `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}')`);
    const indexes = [];
    for (const ix of await all<{ name: string; unique: number; origin: string; partial: number }>(
      db,
      `SELECT name, "unique", origin, partial FROM pragma_index_list('${table}') ORDER BY name`,
    )) {
      const cols = await all<{ name: string }>(db, `SELECT name FROM pragma_index_xinfo('${ix.name}') WHERE key = 1 ORDER BY seqno`);
      const desc = await all<{ desc: number }>(db, `SELECT "desc" FROM pragma_index_xinfo('${ix.name}') WHERE key = 1 ORDER BY seqno`);
      const where = ix.partial
        ? ((await db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").bind(ix.name).first<{ sql: string }>())?.sql ?? "")
            .replace(/^[\s\S]*\bWHERE\b/i, "")
            .replace(/\s+/g, " ")
            .trim()
        : null;
      indexes.push({
        name: ix.origin === "c" ? ix.name : `(${ix.origin})`,
        unique: ix.unique,
        columns: cols.map((c) => c.name),
        desc: desc.map((d) => d.desc),
        where,
      });
    }
    const fks = await all<{ table: string; from: string; to: string; on_delete: string }>(
      db,
      `SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list('${table}') ORDER BY "table", "from"`,
    );
    const checks = ((await db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").bind(table).first<{ sql: string }>())
      ?.sql ?? "")
      .match(/CHECK\s*\([^)]*\)\)?/gi)
      ?.map((c) => c.replace(/\s+/g, " "));
    return { columns, indexes, fks, checks };
  }

  for (const table of PER_ORG_TABLES) {
    it(`${table}: the main database's columns and indexes, no key to organizations`, async () => {
      const want = await shape(main, table);
      const got = await shape(shard, table);
      expect(got.columns).toEqual(want.columns);
      expect(got.indexes).toEqual(want.indexes);
      expect(got.checks).toEqual(want.checks);
      expect(got.fks).toEqual(want.fks.filter((fk) => fk.table !== "organizations"));
    });
  }

  it("holds nothing but the per-organization tables, and the move's change log", async () => {
    const tables = await all<{ name: string }>(
      shard,
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'chunks_fts_v2_%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    );
    expect(tables.map((t) => t.name)).toEqual([...PER_ORG_TABLES, "org_move_changes", "org_move_watch"].sort());
  });

  it("keeps an organization's rows without its account row, and still cascades a conversation's delete", async () => {
    await shard.batch([
      shard.prepare("INSERT INTO conversations (id, organization_id) VALUES ('conv_s', 'org_not_here')"),
      shard.prepare(
        "INSERT INTO messages (id, conversation_id, organization_id, role, content, sequence) VALUES ('msg_s', 'conv_s', 'org_not_here', 'user', 'x', 1)",
      ),
    ]);
    await shard.prepare("DELETE FROM conversations WHERE id = 'conv_s'").run();
    expect((await shard.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())?.n).toBe(0);
  });
});
