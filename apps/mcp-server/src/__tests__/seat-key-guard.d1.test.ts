import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readdirSync } from "node:fs";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import {
  acceptInviteStatements,
  getApiKeyWithOrg,
  insertApiKey,
  mintApiKeyStatement,
  removeSeatStatements,
  resendInviteStatement,
  rowsChanged,
} from "@getengram/db";
import { MIGRATIONS_DIR, applyAllMigrations, applyMigration } from "./miniflare.js";

/**
 * Migration 0066 against real SQLite (engram#898). A key with no seat is the
 * organization owner's, and 0012 made deleting a seat blank its keys' seat,
 * so a seat key that outlived its seat became an owner key. These pin the
 * three layers that now stop it, and the two rebuild procedures the
 * migration's header documents:
 *
 * - minted_seat_id remembers the seat a key was made for, for good;
 * - deleting a seat revokes its keys, and a live key's seat can't change;
 * - the auth lookup refuses a seat key without its seat.
 */

const OWNER_KEY = `engram_sk_live_${"o".repeat(32)}`;
const MEMBER_KEY = `engram_sk_live_${"a".repeat(32)}`;
const REVOKED_MEMBER_KEY = `engram_sk_live_${"r".repeat(32)}`;
const OTHER_ORG_KEY = `engram_sk_live_${"x".repeat(32)}`;

const TRIGGERS = [
  "api_keys_live_seat_guard",
  "api_keys_minted_seat_fixed",
  "api_keys_remember_seat_ins",
  "api_keys_remember_seat_upd",
  "seats_revoke_keys_before_delete",
];

/** Every prepared statement's SQL, in order, with the statements still real. */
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

/** One line per plan step, as production's EXPLAIN QUERY PLAN prints them. */
async function planOf(db: D1Database, sql: string): Promise<string[]> {
  const numbered = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]));
  const count = numbered.length ? Math.max(...numbered) : (sql.match(/\?/g) ?? []).length;
  const params = Array.from({ length: count }, () => "x");
  const { results } = await db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail);
}

/** Planner statistics for many orgs, keys and seats, the way ANALYZE writes them. */
const BUSY_STATS: Array<[table: string, index: string | null, stat: string]> = [
  ["api_keys", null, "100000"],
  ["api_keys", "idx_api_keys_hash", "100000 1"],
  ["api_keys", "idx_api_keys_org", "100000 3"],
  ["api_keys", "idx_api_keys_seat", "100000 50000"],
  ["seats", null, "20000"],
  ["seats", "sqlite_autoindex_seats_1", "20000 1"],
  ["organizations", null, "50000"],
  ["organizations", "sqlite_autoindex_organizations_1", "50000 1"],
];

/**
 * What a real ANALYZE wrote with thousands of one-key orgs and a few teams of
 * one seat each (found by the #898 review): idx_seats_org then looks as
 * selective as the primary key, and a planner free to use it reads every
 * seat of a team that has since grown.
 */
const ONE_SEAT_PER_ORG_STATS: Array<[table: string, index: string | null, stat: string]> = [
  ["api_keys", null, "2040"],
  ["api_keys", "idx_api_keys_hash", "2040 1"],
  ["api_keys", "idx_api_keys_org", "2040 1"],
  ["api_keys", "idx_api_keys_seat", "2040 1000"],
  ["seats", null, "40"],
  ["seats", "idx_seats_org", "40 1"],
  ["seats", "sqlite_autoindex_seats_2", "40 1 1"],
  ["seats", "idx_seats_email", "40 1"],
  ["seats", "idx_seats_invite_token", "40 1"],
  ["seats", "sqlite_autoindex_seats_1", "40 1"],
  ["organizations", null, "2040"],
  ["organizations", "sqlite_autoindex_organizations_1", "2040 1"],
];

async function withStats(db: D1Database, stats = BUSY_STATS): Promise<void> {
  await db.prepare("ANALYZE").run();
  await db.batch([
    db.prepare("DELETE FROM sqlite_stat1"),
    ...stats.map(([table, index, stat]) =>
      db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)").bind(table, index, stat),
    ),
  ]);
  await db.prepare("ANALYZE sqlite_schema").run();
}

async function seed(db: D1Database): Promise<void> {
  await db.batch(
    ["audit_log", "org_identities", "api_keys", "seats", "organizations"].map((t) => db.prepare(`DELETE FROM ${t}`)),
  );
  await db.batch([
    db.prepare("INSERT INTO organizations (id, name, tier, seat_limit) VALUES ('org_team', 'Team', 'team', 5)"),
    db.prepare("INSERT INTO organizations (id, name, tier) VALUES ('org_other', 'Other', 'team')"),
    db.prepare(
      "INSERT INTO seats (id, organization_id, email, accepted_at) VALUES ('seat_a', 'org_team', 'a@example.test', datetime('now'))",
    ),
    db.prepare("INSERT INTO seats (id, organization_id, email) VALUES ('seat_b', 'org_team', 'b@example.test')"),
    db.prepare("INSERT INTO seats (id, organization_id, email) VALUES ('seat_x', 'org_other', 'x@example.test')"),
  ]);
  await insertApiKey(db, "key_owner", "org_team", await hashApiKey(OWNER_KEY), "eng_o", "Default", "read,write", null);
  await insertApiKey(db, "key_a", "org_team", await hashApiKey(MEMBER_KEY), "eng_a", "Seat", "read,write", "seat_a");
  await insertApiKey(db, "key_a_old", "org_team", await hashApiKey(REVOKED_MEMBER_KEY), "eng_r", "Old", "read", "seat_a");
  await db.prepare("UPDATE api_keys SET revoked_at = datetime('now', '-1 day') WHERE id = 'key_a_old'").run();
  await insertApiKey(db, "key_x", "org_other", await hashApiKey(OTHER_ORG_KEY), "eng_x", "Default", "read", null);
}

type KeyRow = { seat_id: string | null; minted_seat_id: string | null; revoked_at: string | null };

const keyRow = (db: D1Database, id: string) =>
  db.prepare("SELECT seat_id, minted_seat_id, revoked_at FROM api_keys WHERE id = ?").bind(id).first<KeyRow>();

/** Who a raw key authenticates as: null (refused), "owner", or its seat. */
async function whoIs(db: D1Database, raw: string): Promise<string | null> {
  const row = await getApiKeyWithOrg(db, await hashApiKey(raw));
  if (!row) return null;
  return row.seat_id ?? "owner";
}

const triggerNames = async (db: D1Database) =>
  (
    await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (" + TRIGGERS.map(() => "?").join(",") + ") ORDER BY name")
      .bind(...TRIGGERS)
      .all<{ name: string }>()
  ).results.map((r) => r.name);

/** The CREATE statements a table's rebuild has to put back: the table, its named indexes, and triggers. */
async function schemaOf(db: D1Database, table: string) {
  const { results } = await db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL")
    .bind(table)
    .all<{ type: string; name: string; sql: string }>();
  return {
    create: results.find((r) => r.type === "table")!.sql,
    indexes: results.filter((r) => r.type === "index").map((r) => r.sql),
    triggers: Object.fromEntries(results.filter((r) => r.type === "trigger").map((r) => [r.name, r.sql])),
  };
}

const renamed = (create: string, from: string, to: string) =>
  create.replace(new RegExp(`^CREATE TABLE (IF NOT EXISTS )?"?${from}"?`, "i"), `CREATE TABLE ${to}`);

describe("Seat keys stay seat keys (engram#898): migration 0066, against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "seat-key-guard", OLD: "seat-key-guard-old", SEATS: "seat-key-guard-seats", KEYS: "seat-key-guard-keys" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
  }, 180_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    await seed(db);
  });

  it("creates all five triggers", async () => {
    expect(await triggerNames(db)).toEqual(TRIGGERS);
  });

  it("leaves api_keys.seat_id the only foreign key to seats that is not ON DELETE CASCADE, after every migration", async () => {
    // The end state, however a migration spelled it: a SET NULL reference to
    // seats anywhere else would bring back "no seat means owner" there.
    const tables = (
      await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
        .all<{ name: string }>()
    ).results.map((r) => r.name);
    const toSeats: string[] = [];
    for (const table of tables) {
      const { results } = await db
        .prepare(`SELECT "table" AS parent, "from" AS col, on_delete FROM pragma_foreign_key_list(?)`)
        .bind(table)
        .all<{ parent: string; col: string; on_delete: string }>();
      for (const fk of results) {
        if (fk.parent.toLowerCase() === "seats" && fk.on_delete !== "CASCADE") toSeats.push(`${table}.${fk.col} ${fk.on_delete}`);
      }
    }
    expect(toSeats).toEqual(["api_keys.seat_id SET NULL"]);
  });

  it("backfills the seat of every key made for one before it ran", async () => {
    const old = await mf.getD1Database("OLD");
    const before = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql") && f < "0066_")
      .sort();
    for (const file of before) {
      if (file.startsWith("0003_")) await old.prepare("ALTER TABLE organizations ADD COLUMN email TEXT").run();
      await applyMigration(old, file);
    }
    await old.batch([
      old.prepare("INSERT INTO organizations (id, name) VALUES ('org_team', 'Team')"),
      old.prepare("INSERT INTO seats (id, organization_id, email) VALUES ('seat_a', 'org_team', 'a@example.test')"),
      old.prepare(
        "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, seat_id) VALUES ('k_seat', 'org_team', 'h1', 'p', 'n', 'seat_a')",
      ),
      old.prepare(
        "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, seat_id) VALUES ('k_owner', 'org_team', 'h2', 'p', 'n', NULL)",
      ),
    ]);
    await applyMigration(old, "0066_seat_key_guard.sql");
    expect(await keyRow(old, "k_seat")).toMatchObject({ seat_id: "seat_a", minted_seat_id: "seat_a" });
    expect(await keyRow(old, "k_owner")).toMatchObject({ seat_id: null, minted_seat_id: null });
  });

  describe("remembering the seat", () => {
    it("records the seat on every insert: by insertApiKey, and by an insert that names none", async () => {
      expect(await keyRow(db, "key_a")).toMatchObject({ seat_id: "seat_a", minted_seat_id: "seat_a" });
      expect(await keyRow(db, "key_owner")).toMatchObject({ seat_id: null, minted_seat_id: null });
      // An insert written before 0066 names no minted_seat_id: the trigger
      // fills it in. D1 counts the trigger's row in meta.changes, which is
      // why every conditional write is judged as 0 against more than 0.
      const res = await db
        .prepare(
          "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, seat_id) VALUES ('key_raw', 'org_team', 'h_raw', 'p', 'n', 'seat_b')",
        )
        .run();
      expect(res.meta.changes).toBeGreaterThan(1);
      expect(await keyRow(db, "key_raw")).toMatchObject({ seat_id: "seat_b", minted_seat_id: "seat_b" });
      // Our own inserts name the seat themselves, so the trigger never fires
      // on them and their count is the row they wrote.
      const own = await insertApiKey(db, "key_own", "org_team", "h_own", "p", "n", "read", "seat_b");
      expect(own.meta.changes).toBe(1);
    });

    it("never lets the recorded seat change", async () => {
      for (const to of ["NULL", "'seat_b'"]) {
        await expect(db.prepare(`UPDATE api_keys SET minted_seat_id = ${to} WHERE id = 'key_a'`).run()).rejects.toThrow(
          /ENGRAM_MINTED_SEAT_FIXED/,
        );
      }
      expect(await keyRow(db, "key_a")).toMatchObject({ minted_seat_id: "seat_a" });
    });
  });

  describe("deleting a seat", () => {
    it("revokes its live keys in the same statement, and they stay refused, never the owner's", async () => {
      await db.prepare("DELETE FROM seats WHERE id = 'seat_a'").run();
      const row = await keyRow(db, "key_a");
      expect(row?.revoked_at).not.toBeNull();
      expect(row).toMatchObject({ seat_id: null, minted_seat_id: "seat_a" });
      expect(await whoIs(db, MEMBER_KEY)).toBeNull();
      expect(await whoIs(db, OWNER_KEY)).toBe("owner");
    });

    it("replays the race: a key made between the old revoke and the old delete ends revoked", async () => {
      // The two requests DELETE /api/seats/:id used to make, with a member's
      // mint landing between them, written as the code before 0066 wrote it.
      await db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE seat_id = 'seat_a' AND revoked_at IS NULL").run();
      const late = `engram_sk_live_${"l".repeat(32)}`;
      await db
        .prepare(
          "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id) VALUES ('key_late', 'org_team', ?, 'p', 'n', 'read,write', 'seat_a')",
        )
        .bind(await hashApiKey(late))
        .run();
      expect(await whoIs(db, late)).toBe("seat_a");
      await db.prepare("DELETE FROM seats WHERE id = 'seat_a'").run();
      const row = await keyRow(db, "key_late");
      expect(row?.revoked_at).not.toBeNull();
      expect(row).toMatchObject({ seat_id: null, minted_seat_id: "seat_a" });
      expect(await whoIs(db, late)).toBeNull();
    });

    it("removeSeatStatements: one batch, judged by the delete, and scoped to the organization", async () => {
      const [revoked, deleted] = await db.batch(removeSeatStatements(db, "seat_a", "org_team"));
      expect(revoked.meta.changes).toBe(1); // key_a; key_a_old was already revoked
      expect(rowsChanged(deleted)).toBe(true);
      expect(await whoIs(db, MEMBER_KEY)).toBeNull();

      const [, none] = await db.batch(removeSeatStatements(db, "seat_x", "org_team"));
      expect(rowsChanged(none)).toBe(false);
      expect(none.meta.changes).toBe(0);
      expect(await db.prepare("SELECT id FROM seats WHERE id = 'seat_x'").first()).not.toBeNull();
    });

    it("lets the org purge and a claim-shaped batch go through", async () => {
      await db.batch([
        db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE organization_id = 'org_team' AND revoked_at IS NULL"),
        db.prepare("DELETE FROM seats WHERE organization_id = 'org_team'"),
      ]);
      expect(await whoIs(db, MEMBER_KEY)).toBeNull();
      await seed(db);
      await db.prepare("DELETE FROM organizations WHERE id = 'org_team'").run();
      expect(await db.prepare("SELECT COUNT(*) AS n FROM seats WHERE organization_id = 'org_team'").first("n")).toBe(0);
      expect(await db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE organization_id = 'org_team'").first("n")).toBe(0);
    });
  });

  describe("a live key's seat never changes", () => {
    it("refuses blanking, moving, and binding an owner key, and changes nothing", async () => {
      for (const sql of [
        "UPDATE api_keys SET seat_id = NULL WHERE id = 'key_a'",
        "UPDATE api_keys SET seat_id = 'seat_b' WHERE id = 'key_a'",
        "UPDATE api_keys SET seat_id = 'seat_b' WHERE id = 'key_owner'",
      ]) {
        await expect(db.prepare(sql).run(), sql).rejects.toThrow(/ENGRAM_LIVE_SEAT_KEY/);
      }
      expect(await keyRow(db, "key_a")).toMatchObject({ seat_id: "seat_a", revoked_at: null });
      expect(await keyRow(db, "key_owner")).toMatchObject({ seat_id: null, minted_seat_id: null });
    });

    it("leaves revoked keys alone: their seat can be blanked", async () => {
      await db.prepare("UPDATE api_keys SET seat_id = NULL WHERE id = 'key_a_old'").run();
      expect(await keyRow(db, "key_a_old")).toMatchObject({ seat_id: null, minted_seat_id: "seat_a" });
    });

    it("aborts DROP TABLE seats, with or without deferred foreign keys, and changes nothing", async () => {
      await expect(db.batch([db.prepare("DROP TABLE seats")])).rejects.toThrow(/ENGRAM_LIVE_SEAT_KEY/);
      await expect(
        db.batch([db.prepare("PRAGMA defer_foreign_keys = on"), db.prepare("DROP TABLE seats")]),
      ).rejects.toThrow(/ENGRAM_LIVE_SEAT_KEY/);
      expect(await db.prepare("SELECT COUNT(*) AS n FROM seats").first("n")).toBe(3);
      expect(await keyRow(db, "key_a")).toMatchObject({ seat_id: "seat_a", revoked_at: null });
      expect(await whoIs(db, MEMBER_KEY)).toBe("seat_a");
    });

    it("aborts a naive rebuild of seats, and changes nothing", async () => {
      const { create } = await schemaOf(db, "seats");
      await expect(
        db.batch([
          db.prepare("PRAGMA defer_foreign_keys = on"),
          db.prepare(renamed(create, "seats", "seats_new")),
          db.prepare("INSERT INTO seats_new SELECT * FROM seats"),
          db.prepare("DROP TABLE seats"),
          db.prepare("ALTER TABLE seats_new RENAME TO seats"),
        ]),
      ).rejects.toThrow(/ENGRAM_LIVE_SEAT_KEY/);
      expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'seats_new'").first()).toBeNull();
      expect(await triggerNames(db)).toEqual(TRIGGERS);
      expect(await whoIs(db, MEMBER_KEY)).toBe("seat_a");
    });
  });

  describe("the auth lookup", () => {
    it("refuses a key made for a seat it no longer has, and a key on another org's seat", async () => {
      const unseated = `engram_sk_live_${"u".repeat(32)}`;
      const foreign = `engram_sk_live_${"f".repeat(32)}`;
      // Neither can be made by any write the triggers allow on a live key, so
      // they are inserted as they would be found.
      await db.batch([
        db
          .prepare(
            "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, seat_id, minted_seat_id) VALUES ('key_unseated', 'org_team', ?, 'p', 'n', NULL, 'seat_a')",
          )
          .bind(await hashApiKey(unseated)),
        db
          .prepare(
            "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, seat_id, minted_seat_id) VALUES ('key_foreign', 'org_team', ?, 'p', 'n', 'seat_x', 'seat_x')",
          )
          .bind(await hashApiKey(foreign)),
      ]);
      expect(await whoIs(db, unseated)).toBeNull();
      expect(await whoIs(db, foreign)).toBeNull();
      expect(await whoIs(db, OWNER_KEY)).toBe("owner");
      expect(await whoIs(db, MEMBER_KEY)).toBe("seat_a");
      expect(await whoIs(db, REVOKED_MEMBER_KEY)).toBeNull();
      expect(await whoIs(db, OTHER_ORG_KEY)).toBe("owner");
    });

    it("seeks every table by index, with and without planner statistics", async () => {
      const rec = recording(db);
      await getApiKeyWithOrg(rec.db, "x");
      expect(rec.sql).toHaveLength(1);
      const check = (plan: string[]) => {
        expect(plan.filter((line) => /^SCAN /.test(line)), plan.join("\n")).toEqual([]);
        expect(plan).toEqual(
          expect.arrayContaining([
            expect.stringMatching(/^SEARCH k USING (COVERING )?INDEX (idx_api_keys_hash|sqlite_autoindex_api_keys_\d+) \(key_hash=\?\)$/),
            expect.stringMatching(/^SEARCH o USING (COVERING )?INDEX sqlite_autoindex_organizations_1 \(id=\?\)$/),
            expect.stringMatching(/^SEARCH s USING (COVERING )?INDEX sqlite_autoindex_seats_1 \(id=\?\)( LEFT-JOIN)?$/),
          ]),
        );
      };
      check(await planOf(db, rec.sql[0]));
      await withStats(db);
      try {
        check(await planOf(db, rec.sql[0]));
      } finally {
        await db.prepare("DELETE FROM sqlite_stat1").run();
        await db.prepare("ANALYZE sqlite_schema").run();
      }
    });
  });

  describe("every statement this change adds", () => {
    it("names seats by primary key under any statistics: never a walk of a team's seats", async () => {
      const rec = recording(db);
      await getApiKeyWithOrg(rec.db, "x");
      for (const seatId of [null, "seat_a"]) {
        mintApiKeyStatement(rec.db, { callerKeyId: "k", organizationId: "o", seatId, id: "i", keyHash: "h", keyPrefix: "p", name: "n", scopes: "s" });
      }
      acceptInviteStatements(rec.db, { seatId: "s", organizationId: "o", tokenHash: "t", keyId: "k", keyHash: "h", keyPrefix: "p", keyName: "n", scopes: "s" });
      removeSeatStatements(rec.db, "s", "o");
      resendInviteStatement(rec.db, "s", "o", "t");
      expect(rec.sql).toHaveLength(8);

      const ORG_WALKS = /idx_seats_org|sqlite_autoindex_seats_2|idx_seats_email|idx_api_keys_org/;
      const check = async (label: string) => {
        for (const sql of rec.sql) {
          const plan = await planOf(db, sql);
          const where = `${label}: ${sql.replace(/\s+/g, " ").slice(0, 80)}\n${plan.join("\n")}`;
          expect(plan.filter((line) => /^SCAN /.test(line)), where).toEqual([]);
          expect(plan.filter((line) => ORG_WALKS.test(line)), where).toEqual([]);
        }
      };
      await check("no statistics");
      try {
        for (const [label, stats] of [["many orgs", BUSY_STATS], ["one seat per org", ONE_SEAT_PER_ORG_STATS]] as const) {
          await withStats(db, [...stats]);
          await check(label);
        }
      } finally {
        await db.prepare("DELETE FROM sqlite_stat1").run();
        await db.prepare("ANALYZE sqlite_schema").run();
      }
    });
  });

  describe("minting from the caller's own key", () => {
    const mint = (callerKeyId: string, seatId: string | null, id: string) =>
      mintApiKeyStatement(db, {
        callerKeyId,
        organizationId: "org_team",
        seatId,
        id,
        keyHash: `hash_${id}`,
        keyPrefix: "p",
        name: "n",
        scopes: "read",
      }).run();

    it("mints for a live owner key, with no seat", async () => {
      expect(rowsChanged(await mint("key_owner", null, "k1"))).toBe(true);
      expect(await keyRow(db, "k1")).toMatchObject({ seat_id: null, minted_seat_id: null, revoked_at: null });
    });

    it("mints for a live member key, bound to its seat", async () => {
      expect(rowsChanged(await mint("key_a", "seat_a", "k2"))).toBe(true);
      expect(await keyRow(db, "k2")).toMatchObject({ seat_id: "seat_a", minted_seat_id: "seat_a" });
    });

    it("mints nothing for a revoked caller, a removed seat, another seat, another org, or a member asking for an owner key", async () => {
      const refused: Array<[string, string | null]> = [
        ["key_a_old", "seat_a"], // revoked
        ["key_a", "seat_b"], // not the caller's seat
        ["key_a", null], // a member key can never make an owner key
        ["key_x", null], // another organization's key
        ["key_nobody", null], // no such key
      ];
      for (const [i, [caller, seat]] of refused.entries()) {
        const res = await mint(caller, seat, `refused_${i}`);
        expect(res.meta.changes, `${caller} → ${seat}`).toBe(0);
      }
      await db.batch(removeSeatStatements(db, "seat_a", "org_team"));
      expect((await mint("key_a", "seat_a", "after_removal")).meta.changes).toBe(0);
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE id LIKE 'refused_%' OR id = 'after_removal'").first("n"),
      ).toBe(0);
    });
  });

  describe("accepting an invite", () => {
    const TOKEN_HASH = "hash_of_invite_token";
    const accept = (keyId: string, tokenHash = TOKEN_HASH) =>
      db.batch(
        acceptInviteStatements(db, {
          seatId: "seat_b",
          organizationId: "org_team",
          tokenHash,
          keyId,
          keyHash: `hash_${keyId}`,
          keyPrefix: "p",
          keyName: "Seat",
          scopes: "read,write,search,delete",
        }),
      );

    beforeEach(async () => {
      await db.prepare("UPDATE seats SET invite_token_hash = ? WHERE id = 'seat_b'").bind(TOKEN_HASH).run();
    });

    it("mints one key, bound to the seat, and marks the seat accepted, keeping its address and token", async () => {
      const [minted, marked] = await accept("k_accept");
      expect(rowsChanged(minted) && rowsChanged(marked)).toBe(true);
      expect(await keyRow(db, "k_accept")).toMatchObject({ seat_id: "seat_b", minted_seat_id: "seat_b" });
      const seat = await db
        .prepare("SELECT email, accepted_at, invite_token_hash FROM seats WHERE id = 'seat_b'")
        .first<{ email: string; accepted_at: string | null; invite_token_hash: string }>();
      expect(seat?.accepted_at).not.toBeNull();
      expect(seat).toMatchObject({ email: "b@example.test", invite_token_hash: TOKEN_HASH });
    });

    it("a second accept of the same link mints nothing", async () => {
      await accept("k_first");
      const [minted, marked] = await accept("k_second");
      expect([minted.meta.changes, marked.meta.changes]).toEqual([0, 0]);
      expect(await keyRow(db, "k_second")).toBeNull();
    });

    it("mints nothing on a stale token, an expired invite, or a cancelled one", async () => {
      expect((await accept("k_stale", "some_other_hash"))[0].meta.changes).toBe(0);
      await db.prepare("UPDATE seats SET invited_at = datetime('now', '-15 days') WHERE id = 'seat_b'").run();
      expect((await accept("k_expired"))[0].meta.changes).toBe(0);
      await db.prepare("UPDATE seats SET invited_at = datetime('now') WHERE id = 'seat_b'").run();
      await db.batch(removeSeatStatements(db, "seat_b", "org_team"));
      expect((await accept("k_cancelled"))[0].meta.changes).toBe(0);
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE id IN ('k_stale', 'k_expired', 'k_cancelled')").first("n"),
      ).toBe(0);
    });

    it("mints nothing once an operator has deleted the organization", async () => {
      // The operator's delete revokes every key and leaves the seats as they
      // are, so the invite would otherwise still be open (found by the #898 review).
      await db.prepare("UPDATE organizations SET deleted_at = datetime('now') WHERE id = 'org_team'").run();
      const [minted, marked] = await accept("k_deleted_org");
      expect([minted.meta.changes, marked.meta.changes]).toEqual([0, 0]);
      expect(await keyRow(db, "k_deleted_org")).toBeNull();
    });
  });

  describe("the rebuild procedures in the migration's header", () => {
    it("rebuilds seats: keys keep their seats, every trigger is back, and removal still revokes", async () => {
      const rebuilt = await mf.getD1Database("SEATS");
      await applyAllMigrations(rebuilt);
      await seed(rebuilt);
      const seats = await schemaOf(rebuilt, "seats");
      const keys = await schemaOf(rebuilt, "api_keys");
      await rebuilt.batch([
        rebuilt.prepare("PRAGMA defer_foreign_keys = on"),
        rebuilt.prepare("DROP TRIGGER api_keys_live_seat_guard"),
        rebuilt.prepare(renamed(seats.create, "seats", "seats_new")),
        rebuilt.prepare("INSERT INTO seats_new SELECT * FROM seats"),
        rebuilt.prepare("DROP TABLE seats"),
        rebuilt.prepare("ALTER TABLE seats_new RENAME TO seats"),
        ...seats.indexes.map((sql) => rebuilt.prepare(sql)),
        rebuilt.prepare(
          `UPDATE api_keys SET seat_id = minted_seat_id WHERE seat_id IS NULL
             AND minted_seat_id IS NOT NULL AND revoked_at IS NULL
             AND minted_seat_id IN (SELECT id FROM seats)`,
        ),
        rebuilt.prepare(seats.triggers.seats_revoke_keys_before_delete),
        rebuilt.prepare(keys.triggers.api_keys_live_seat_guard),
      ]);
      expect(await triggerNames(rebuilt)).toEqual(TRIGGERS);
      expect(await keyRow(rebuilt, "key_a")).toMatchObject({ seat_id: "seat_a", minted_seat_id: "seat_a", revoked_at: null });
      expect(await whoIs(rebuilt, MEMBER_KEY)).toBe("seat_a");
      await expect(rebuilt.prepare("UPDATE api_keys SET seat_id = NULL WHERE id = 'key_a'").run()).rejects.toThrow(
        /ENGRAM_LIVE_SEAT_KEY/,
      );
      await rebuilt.prepare("DELETE FROM seats WHERE id = 'seat_a'").run();
      expect((await keyRow(rebuilt, "key_a"))?.revoked_at).not.toBeNull();
      expect(await whoIs(rebuilt, MEMBER_KEY)).toBeNull();
    });

    it("rebuilds api_keys: every column and trigger is back, and removal still revokes", async () => {
      const rebuilt = await mf.getD1Database("KEYS");
      await applyAllMigrations(rebuilt);
      await seed(rebuilt);
      const seats = await schemaOf(rebuilt, "seats");
      const keys = await schemaOf(rebuilt, "api_keys");
      await rebuilt.batch([
        rebuilt.prepare("PRAGMA defer_foreign_keys = on"),
        rebuilt.prepare("DROP TRIGGER seats_revoke_keys_before_delete"),
        rebuilt.prepare(renamed(keys.create, "api_keys", "api_keys_new")),
        rebuilt.prepare("INSERT INTO api_keys_new SELECT * FROM api_keys"),
        rebuilt.prepare("DROP TABLE api_keys"),
        rebuilt.prepare("ALTER TABLE api_keys_new RENAME TO api_keys"),
        ...keys.indexes.map((sql) => rebuilt.prepare(sql)),
        ...Object.values(keys.triggers).map((sql) => rebuilt.prepare(sql)),
        rebuilt.prepare(seats.triggers.seats_revoke_keys_before_delete),
      ]);
      expect(await triggerNames(rebuilt)).toEqual(TRIGGERS);
      expect(await keyRow(rebuilt, "key_a")).toMatchObject({ seat_id: "seat_a", minted_seat_id: "seat_a", revoked_at: null });
      expect(await whoIs(rebuilt, MEMBER_KEY)).toBe("seat_a");
      expect(await whoIs(rebuilt, OWNER_KEY)).toBe("owner");
      await expect(rebuilt.prepare("UPDATE api_keys SET seat_id = NULL WHERE id = 'key_a'").run()).rejects.toThrow(
        /ENGRAM_LIVE_SEAT_KEY/,
      );
      await rebuilt.prepare("DELETE FROM seats WHERE id = 'seat_a'").run();
      expect(await whoIs(rebuilt, MEMBER_KEY)).toBeNull();
    });
  });
});
