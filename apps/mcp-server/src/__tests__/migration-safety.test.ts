import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_DIR } from "./miniflare.js";

/**
 * Migrations may not undo the seat-key guard (engram#898).
 *
 * A key with no seat is the organization owner's. 0012 made api_keys.seat_id
 * ON DELETE SET NULL, and a DROP TABLE runs an implicit DELETE that fires that
 * SET NULL without firing any trigger, so rebuilding seats would turn every
 * member's key into an owner key at once. 0066 makes such a rebuild abort,
 * and these rules keep later migrations from walking around it:
 *
 * - no DROP or RENAME of seats, api_keys or organizations, and no table
 *   renamed into one of those names (the last step of a rebuild);
 * - no DROP TRIGGER of the five guard triggers;
 * - any new reference to seats must be ON DELETE CASCADE, never SET NULL.
 *
 * Every migration file is checked except the ones that predate the guard.
 * Wrangler applies any unapplied file whatever its number, so a file numbered
 * into a gap below 0066 would run after it in production and is checked too.
 *
 * A rebuild that truly has to happen follows the procedure in 0066's header,
 * in one migration added to ALLOWED after review. An allowed migration must
 * still re-create every trigger it drops, including the ones a DROP TABLE
 * removes without naming them. Foreign keys are checked on the end state of
 * every migration by seat-key-guard.d1.test.ts, whatever the spelling.
 */

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The migrations that predate the guard, by number: each must stay exactly one file. */
const BEFORE_GUARD = new Set([...range(1, 53), ...range(55, 64)]);

const GUARDED_TABLES = ["seats", "api_keys", "organizations"];

/** Reviewed exceptions, by file name. Each must follow 0066's header procedure. */
const ALLOWED: string[] = [];

const GUARD_FILE = "0066_seat_key_guard.sql";

/** The guard triggers on each table, which a DROP TABLE of it removes without naming them. */
const TRIGGERS_ON: Record<string, string[]> = {
  seats: ["seats_revoke_keys_before_delete"],
  api_keys: [
    "api_keys_live_seat_guard",
    "api_keys_minted_seat_fixed",
    "api_keys_remember_seat_ins",
    "api_keys_remember_seat_upd",
  ],
};

const numberOf = (file: string) => Number(file.slice(0, 4));

/** The files these rules check: every .sql file but the ones that predate the guard. */
function checkedFiles(files: string[]): string[] {
  return files.filter((f) => f.endsWith(".sql") && !BEFORE_GUARD.has(numberOf(f))).sort();
}

/**
 * The SQL as the rules read it. Comments go, outside quotes only. A quoted
 * word loses its quotes, so "seats", [seats], `seats` and 'seats' all read
 * as seats. Any other quoted text is blanked, so prose in a string literal
 * never trips a rule. Schema prefixes (main., temp.) go.
 */
function normalize(sql: string): string {
  const closers: Record<string, string> = { "'": "'", '"': '"', "`": "`", "[": "]" };
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
      continue;
    }
    const close = closers[ch];
    if (close) {
      let j = i + 1;
      let text = "";
      while (j < sql.length) {
        if (sql[j] === close) {
          if (close !== "]" && sql[j + 1] === close) {
            text += close;
            j += 2;
            continue;
          }
          break;
        }
        text += sql[j];
        j++;
      }
      out += /^\w+$/.test(text) ? text : "''";
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/\b(?:main|temp)\s*\.\s*/gi, "");
}

const triggerNames = (sql: string, verb: "CREATE" | "DROP") =>
  [...normalize(sql).matchAll(new RegExp(`\\b${verb}\\s+(?:TEMP(?:ORARY)?\\s+)?TRIGGER\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(\\w+)`, "gi"))].map(
    (m) => m[1].toLowerCase(),
  );

const GUARDS = triggerNames(readFileSync(join(MIGRATIONS_DIR, GUARD_FILE), "utf8"), "CREATE");

/** What is wrong with one migration, as readable lines; empty when it is fine. */
function problems(name: string, sql: string): string[] {
  const body = normalize(sql);
  const allowed = ALLOWED.includes(name);
  const tables = GUARDED_TABLES.join("|");
  const found: string[] = [];

  const droppedTables = [...body.matchAll(new RegExp(`\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${tables})\\b`, "gi"))].map((m) =>
    m[1].toLowerCase(),
  );

  if (!allowed) {
    for (const table of droppedTables) found.push(`drops ${table}`);
    for (const m of body.matchAll(new RegExp(`\\bALTER\\s+TABLE\\s+(${tables})\\s+RENAME\\s+TO\\b`, "gi"))) {
      found.push(`renames ${m[1].toLowerCase()}`);
    }
    for (const m of body.matchAll(new RegExp(`\\bRENAME\\s+TO\\s+(${tables})\\b`, "gi"))) {
      found.push(`renames a table to ${m[1].toLowerCase()}`);
    }
    for (const dropped of triggerNames(sql, "DROP")) {
      if (GUARDS.includes(dropped)) found.push(`drops the guard trigger ${dropped}`);
    }
    for (const m of body.matchAll(/\bREFERENCES\s+seats\b(?:\s*\(\s*\w+\s*\))?([^,)]*)/gi)) {
      if (!/\bON\s+DELETE\s+CASCADE\b/i.test(m[1])) found.push("references seats without ON DELETE CASCADE");
    }
  } else {
    const created = new Set(triggerNames(sql, "CREATE"));
    const dropped = new Set([...triggerNames(sql, "DROP"), ...droppedTables.flatMap((t) => TRIGGERS_ON[t] ?? [])]);
    for (const trigger of dropped) {
      if (!created.has(trigger)) found.push(`drops ${trigger} and never re-creates it`);
    }
  }
  return found;
}

describe("migration safety: the seat-key guard stays in force (engram#898)", () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));

  it("knows the five guard triggers by reading 0066", () => {
    expect([...GUARDS].sort()).toEqual([...TRIGGERS_ON.seats, ...TRIGGERS_ON.api_keys].sort());
  });

  it("knows the migrations that predate the guard: exactly one file for each of their numbers", () => {
    for (const n of BEFORE_GUARD) expect(files.filter((f) => numberOf(f) === n), `migration ${n}`).toHaveLength(1);
  });

  it("finds nothing wrong in any other migration", () => {
    const checked = checkedFiles(files);
    expect(checked).toContain(GUARD_FILE);
    const report = checked.flatMap((f) => problems(f, readFileSync(join(MIGRATIONS_DIR, f), "utf8")).map((p) => `${f}: ${p}`));
    expect(report).toEqual([]);
  });

  it("has no unreviewed exceptions", () => {
    expect(ALLOWED).toEqual([]);
  });

  describe("the rules themselves", () => {
    it("checks a late file numbered into a gap below 0066, and every file from 0066 on", () => {
      expect(
        checkedFiles(["0001_init.sql", "0054_late.sql", "0064_x.sql", "0065_y.sql", "0066_seat_key_guard.sql", "0070_z.sql", "README.md"]),
      ).toEqual(["0054_late.sql", "0065_y.sql", "0066_seat_key_guard.sql", "0070_z.sql"]);
    });

    const refused: Array<[string, string]> = [
      ["DROP TABLE seats;", "drops seats"],
      ["DROP TABLE IF EXISTS api_keys;", "drops api_keys"],
      ["drop table organizations;", "drops organizations"],
      ["DROP TABLE main.seats;", "drops seats"],
      ['DROP TABLE "main"."seats";', "drops seats"],
      ["DROP TABLE [seats];", "drops seats"],
      ["DROP TABLE 'seats';", "drops seats"],
      ["DROP TABLE `api_keys`;", "drops api_keys"],
      ["ALTER TABLE seats RENAME TO seats_old;", "renames seats"],
      ['ALTER TABLE "seats" RENAME TO seats_old;', "renames seats"],
      ["ALTER TABLE seats_new RENAME TO seats;", "renames a table to seats"],
      ["ALTER TABLE seats_new RENAME TO [seats];", "renames a table to seats"],
      ["DROP TRIGGER api_keys_live_seat_guard;", "drops the guard trigger api_keys_live_seat_guard"],
      ["DROP TRIGGER IF EXISTS seats_revoke_keys_before_delete;", "drops the guard trigger seats_revoke_keys_before_delete"],
      ["DROP TRIGGER main.api_keys_live_seat_guard;", "drops the guard trigger api_keys_live_seat_guard"],
      ['DROP TRIGGER "api_keys_minted_seat_fixed";', "drops the guard trigger api_keys_minted_seat_fixed"],
      ["ALTER TABLE vault ADD COLUMN seat_id TEXT REFERENCES seats(id) ON DELETE SET NULL;", "references seats without ON DELETE CASCADE"],
      ["CREATE TABLE t (seat_id TEXT REFERENCES seats(id));", "references seats without ON DELETE CASCADE"],
      ["ALTER TABLE t ADD COLUMN s TEXT REFERENCES seats ON DELETE SET NULL;", "references seats without ON DELETE CASCADE"],
      ['CREATE TABLE t (s TEXT REFERENCES "seats"("id") ON DELETE SET NULL);', "references seats without ON DELETE CASCADE"],
      ["CREATE TABLE t (s TEXT, FOREIGN KEY (s) REFERENCES seats(id) ON DELETE SET DEFAULT);", "references seats without ON DELETE CASCADE"],
    ];
    it.each(refused)("refuses %s", (sql, problem) => {
      expect(problems("0099_example.sql", sql)).toContain(problem);
    });

    const fine = [
      "-- DROP TABLE seats would blank every key's seat\nSELECT 1;",
      "/* ALTER TABLE seats_new RENAME TO seats */ SELECT 1;",
      "INSERT INTO notes (body) VALUES ('DROP TABLE seats; -- prose, not code');",
      "CREATE TABLE t (seat_id TEXT REFERENCES seats(id) ON DELETE CASCADE, n INTEGER);",
      "ALTER TABLE seats RENAME COLUMN role TO seat_role;",
      "ALTER TABLE seats ADD COLUMN note TEXT;",
      "DROP TABLE seats_archive;",
      "ALTER TABLE api_keys ADD COLUMN label TEXT;",
      "DROP TRIGGER org_move_conversations_ins;",
    ];
    it.each(fine)("lets %s through", (sql) => {
      expect(problems("0099_example.sql", sql)).toEqual([]);
    });

    it("lets an allowed migration rebuild, but only if it re-creates every guard trigger it drops, named or not", () => {
      ALLOWED.push("0099_rebuild.sql");
      try {
        const seatsRebuild =
          "DROP TRIGGER api_keys_live_seat_guard;\nCREATE TABLE seats_new (id TEXT PRIMARY KEY);\nDROP TABLE seats;\nALTER TABLE seats_new RENAME TO seats;\n";
        expect(problems("0099_rebuild.sql", seatsRebuild).sort()).toEqual([
          "drops api_keys_live_seat_guard and never re-creates it",
          "drops seats_revoke_keys_before_delete and never re-creates it",
        ]);
        const trigger = (name: string, table: string) =>
          `CREATE TRIGGER ${name} BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'x'); END;\n`;
        expect(
          problems(
            "0099_rebuild.sql",
            seatsRebuild + trigger("api_keys_live_seat_guard", "api_keys") + trigger("seats_revoke_keys_before_delete", "seats"),
          ),
        ).toEqual([]);

        // The header's api_keys rebuild keeps 0012's SET NULL reference; the
        // end-state check in seat-key-guard.d1 allows exactly that one.
        const keysRebuild =
          "DROP TRIGGER seats_revoke_keys_before_delete;\nCREATE TABLE api_keys_new (id TEXT PRIMARY KEY, seat_id TEXT REFERENCES seats(id) ON DELETE SET NULL);\nDROP TABLE api_keys;\nALTER TABLE api_keys_new RENAME TO api_keys;\n";
        expect(problems("0099_rebuild.sql", keysRebuild)).toHaveLength(5);
        expect(
          problems(
            "0099_rebuild.sql",
            keysRebuild +
              trigger("seats_revoke_keys_before_delete", "seats") +
              TRIGGERS_ON.api_keys.map((name) => trigger(name, "api_keys")).join(""),
          ),
        ).toEqual([]);
      } finally {
        ALLOWED.pop();
      }
    });
  });
});
