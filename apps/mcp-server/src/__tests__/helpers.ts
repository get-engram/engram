import { vi } from "vitest";
import type { AuthContext } from "../types.js";

export function testReader(organizationId: string): AuthContext {
  return { organizationId, apiKeyId: "key_reader", tier: "free", scopes: ["read"] };
}

/**
 * A request that is never answered. It ends only as a fetch does, when the
 * time limit it was given passes, so code that gives it none waits for ever.
 */
export function noAnswer(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}

/** Makes every time limit (AbortSignal.timeout) pass after 10 ms. */
export function shortLimits(): void {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(10));
}

// Mock D1 result types
interface D1Result {
  results: unknown[];
  success: boolean;
  meta: Record<string, unknown>;
}

// Counter columns that real SQLite defaults to 0 but a hand-rolled INSERT
// leaves undefined. Applied when the mock hands back a usage row so the
// tier gates read numbers, as they do in production.
const COUNTER_DEFAULTS: Record<string, Record<string, number>> = {
  usage: { messages_stored: 0, searches_run: 0, api_requests: 0, chunks_indexed: 0 },
};

// Create a mock D1 database that stores data in memory
export function createMockD1(): D1Database {
  const tables: Record<string, Record<string, unknown>[]> = {};
  // SQLite's implicit rowid, per table: assigned on insert (a REPLACE deletes
  // the old row and inserts a new one, so it gets a new rowid) and kept off
  // the row object, so `SELECT *` results do not grow a column. Read through
  // `rowid > ?`, `ORDER BY rowid` and `rowid AS rid` in all() — the rowid
  // keyset pages (engram#561).
  const rowids = new WeakMap<object, number>();
  const lastRowid: Record<string, number> = {};

  function getTable(name: string) {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  }

  function addRow(name: string, row: Record<string, unknown>) {
    lastRowid[name] = (lastRowid[name] ?? 0) + 1;
    rowids.set(row, lastRowid[name]);
    getTable(name).push(row);
  }

  function rowidOf(row: Record<string, unknown>): number {
    const rowid = rowids.get(row);
    if (rowid === undefined) throw new Error("mock D1: a row was stored without a rowid");
    return rowid;
  }

  const mockStatement = (sql: string, bindings: unknown[] = []) => {
    return {
      bind: (...args: unknown[]) => mockStatement(sql, args),
      run: vi.fn(async (): Promise<D1Result> => {
        // An append's message INSERT (engram#905): SQLite gives the message
        // the conversation's highest sequence plus one as the statement runs,
        // and RETURNING hands it back. The value in the sequence column's
        // place is the conversation id its subquery reads.
        const appended = sql.match(
          /^\s*INSERT\s+INTO\s+messages\s*\(([^)]+)\)\s*VALUES[\s\S]*SELECT MAX\(sequence\) FROM messages WHERE conversation_id = \?[\s\S]*RETURNING\s+sequence\s*$/i
        );
        if (appended) {
          const cols = appended[1].split(",").map((c) => c.trim());
          const row: Record<string, unknown> = {};
          cols.forEach((col, i) => {
            if (col !== "sequence") {
              row[col] = bindings[i] ?? null;
              return;
            }
            const sequences = getTable("messages")
              .filter((r) => r.conversation_id === bindings[i])
              .map((r) => Number(r.sequence) || 0);
            row.sequence = (sequences.length > 0 ? Math.max(...sequences) : 0) + 1;
          });
          addRow("messages", row);
          return { results: [{ sequence: row.sequence }], success: true, meta: { changes: 1 } };
        }

        // Simple INSERT handler
        const insertMatch = sql.match(/INSERT\s+(?:OR\s+(IGNORE|REPLACE)\s+)?INTO\s+(\w+)/i);
        if (insertMatch) {
          const table = getTable(insertMatch[2]);
          // Extract column names
          const colMatch = sql.match(/\(([^)]+)\)\s+VALUES/i);
          if (colMatch) {
            const cols = colMatch[1].split(",").map((c) => c.trim());
            const row: Record<string, unknown> = {};
            cols.forEach((col, i) => {
              row[col] = bindings[i] ?? null;
            });
            // An explicit conflict target behaves as it does in SQLite: a row
            // that already matches on those columns is not inserted again, and
            // meta.changes reports it (0) the way a claim-style upsert reads
            // it. The DO UPDATE branch is not modelled here; code that depends
            // on it is tested against real SQLite (stripe-webhook-events.d1).
            const target = sql.match(/ON\s+CONFLICT\s*\(([^)]+)\)/i);
            if (target) {
              const keys = target[1].split(",").map((k) => k.trim());
              const clash = table.some((r) => keys.every((k) => r[k] === row[k]));
              if (clash) return { results: [], success: true, meta: { changes: 0 } };
              addRow(insertMatch[2], row);
              return { results: [], success: true, meta: { changes: 1 } };
            }
            // INSERT OR REPLACE (chunk rows on re-index): the row with the
            // same primary key is replaced, so a re-index of the same window
            // upserts instead of duplicating.
            if (/replace/i.test(insertMatch[1] ?? "") && row.id !== undefined) {
              const dup = table.findIndex((r) => r.id === row.id);
              if (dup !== -1) table.splice(dup, 1);
            }
            addRow(insertMatch[2], row);
          }
          return { results: [], success: true, meta: {} };
        }
        // UPDATE t SET a = ?, b = ? WHERE id = ? [AND organization_id = ?] —
        // a plain column rewrite (updateMessageContent after a content
        // restore, engram#541) is applied, so tests can read the row back.
        // Anything with an expression in SET stays a no-op, as before.
        const plainUpdate = sql.match(
          /^\s*UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+id = \?(\s+AND\s+organization_id = \?)?\s*$/is
        );
        if (plainUpdate) {
          const sets = plainUpdate[2].split(",").map((part) => part.trim());
          if (sets.every((part) => /^\w+\s*=\s*\?$/.test(part))) {
            const cols = sets.map((part) => part.split("=")[0].trim());
            const id = bindings[cols.length];
            const org = plainUpdate[3] ? bindings[cols.length + 1] : undefined;
            for (const row of getTable(plainUpdate[1])) {
              if (row.id === id && (org === undefined || row.organization_id === org)) {
                cols.forEach((col, i) => (row[col] = bindings[i]));
              }
            }
          }
          return { results: [], success: true, meta: {} };
        }
        // Simple UPDATE handler
        if (sql.match(/UPDATE/i)) {
          return { results: [], success: true, meta: {} };
        }
        // Simple DELETE handler
        if (sql.match(/DELETE/i)) {
          const tableMatch = sql.match(/FROM\s+(\w+)/i);
          if (tableMatch) {
            const tableName = tableMatch[1];
            // Simple: clear entries matching first binding as an ID field
            tables[tableName] = (tables[tableName] || []).filter((row) => {
              // Check conversation_id, id, or event_id (stripe_webhook_events)
              return (
                row.conversation_id !== bindings[0] &&
                row.id !== bindings[0] &&
                row.event_id !== bindings[0]
              );
            });
          }
          return { results: [], success: true, meta: {} };
        }
        return { results: [], success: true, meta: {} };
      }),
      first: vi.fn(async () => {
        // Keyword-search probe (engram#564): the mock has no FTS index, so
        // nothing matches and the ranked query is never sent.
        if (sql.includes("chunks_fts_v2 MATCH")) return { n: 0 };
        // Upserts and atomic counters hand their row back via RETURNING and
        // have no FROM clause. The two shapes the tier gates rely on are
        // modelled here — INSERT … ON CONFLICT(keys) … RETURNING *, and
        // UPDATE t SET c = c + ? … WHERE … [AND c + ? <= ?] RETURNING c —
        // so limited tiers run their real gates in tests instead of reading
        // every reservation as "exceeded".
        const upsert = sql.match(
          /INSERT\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES[\s\S]*ON\s+CONFLICT\s*\(([^)]+)\)[\s\S]*RETURNING\s+\*/i
        );
        if (upsert) {
          const table = getTable(upsert[1]);
          const cols = upsert[2].split(",").map((c) => c.trim());
          const keys = upsert[3].split(",").map((k) => k.trim());
          const input: Record<string, unknown> = {};
          cols.forEach((col, i) => {
            input[col] = bindings[i] ?? null;
          });
          let row = table.find((r) => keys.every((k) => r[k] === input[k]));
          if (!row) {
            row = { ...(COUNTER_DEFAULTS[upsert[1]] ?? {}), ...input };
            addRow(upsert[1], row);
          }
          return { ...(COUNTER_DEFAULTS[upsert[1]] ?? {}), ...row };
        }
        const counter = sql.match(
          /UPDATE\s+(\w+)\s+SET\s+(\w+)\s*=\s*\2\s*\+\s*\?[\s\S]*?WHERE\s+([\s\S]*?)\s+RETURNING\s+(\w+)/i
        );
        if (counter) {
          const [, tableName, col, where, ret] = counter;
          const table = getTable(tableName);
          // Equality terms bind in order after the delta; a `c + ? <= ?`
          // guard binds (delta, limit) after them, as in the real queries.
          const eqCols = [...where.matchAll(/(\w+)\s*=\s*\?/g)].map((m) => m[1]);
          const guarded = /\w+\s*\+\s*\?\s*<=\s*\?/.test(where);
          const delta = Number(bindings[0]);
          const row = table.find((r) => eqCols.every((c, i) => r[c] === bindings[1 + i]));
          if (!row) return null;
          const current = Number(row[col] ?? 0);
          if (guarded && current + delta > Number(bindings[1 + eqCols.length + 1])) {
            return null;
          }
          row[col] = current + delta;
          return { [ret]: row[col] };
        }

        const tableMatch = sql.match(/FROM\s+(\w+)/i);
        if (!tableMatch) return null;
        const table = getTable(tableMatch[1]);

        // Period row lookup (getUsage) — keyed by org + period, not id.
        if (sql.includes("organization_id = ? AND period = ?") && bindings.length >= 2) {
          const row = table.find(
            (r) => r.organization_id === bindings[0] && r.period === bindings[1]
          );
          return row ? { ...(COUNTER_DEFAULTS[tableMatch[1]] ?? {}), ...row } : null;
        }

        // COUNT(*) query
        if (sql.includes("COUNT(*)")) {
          let rows = [...table];
          if (sql.includes("organization_id = ?") && bindings.length >= 1) {
            rows = rows.filter((r) => r.organization_id === bindings[0]);
          }
          return { count: rows.length };
        }

        // Simple WHERE id = ? AND organization_id = ?
        if (sql.includes("WHERE") && bindings.length >= 1) {
          const row = table.find((r) => {
            if (sql.includes("key_hash") && bindings[0]) {
              return r.key_hash === bindings[0];
            }
            if (bindings.length >= 2) {
              return r.id === bindings[0] && r.organization_id === bindings[1];
            }
            return r.id === bindings[0];
          });
          return row || null;
        }

        // MAX(sequence) query
        if (sql.includes("MAX(sequence)")) {
          const convMsgs = table.filter(
            (r) => r.conversation_id === bindings[0]
          );
          const maxSeq = convMsgs.reduce(
            (max: number | null, r) =>
              r.sequence != null
                ? Math.max(max ?? 0, r.sequence as number)
                : max,
            null
          );
          return { max_seq: maxSeq };
        }

        return table[0] || null;
      }),
      all: vi.fn(async (): Promise<D1Result> => {
        const tableMatch = sql.match(/\bFROM\s+(\w+)/i);
        if (!tableMatch) return { results: [], success: true, meta: {} };
        const table = getTable(tableMatch[1]);

        let results = [...table];

        // everyDatabase and residenceIn distinguish an empty catalog from
        // a failed answer by putting this known row ahead of the catalog.
        if (tableMatch[1] === "org_databases" && sql.includes("SELECT '' AS organization_id")) {
          results.unshift({ organization_id: "", binding: "DB", state: "live", moving_to: null, moved_from: null });
        }

        // FTS query — will match against chunks_fts which doesn't exist in mock
        if (sql.includes("chunks_fts")) {
          return { results: [], success: true, meta: {} };
        }

        // Filter by id IN (...) — used by getChunksByIds and conversation metadata
        // Must run before generic organization_id filter since org binding is last
        if (sql.includes("id IN (") && !sql.includes("vectorize_id") && !sql.includes("chunk_id")) {
          const hasOrgFilter = sql.includes("organization_id = ?");
          const orgId = hasOrgFilter ? bindings[bindings.length - 1] : null;
          const ids = hasOrgFilter ? bindings.slice(0, -1) : bindings;
          results = results.filter((r) => ids.includes(r.id));
          if (orgId) {
            results = results.filter((r) => r.organization_id === orgId);
          }
          return { results, success: true, meta: {} };
        }

        // Filter by vectorize_id IN (...)
        if (sql.includes("vectorize_id IN")) {
          results = results.filter((r) =>
            bindings.includes(r.vectorize_id)
          );
          return { results, success: true, meta: {} };
        }

        // Filter by organization_id. The queries that scope a conversation
        // first (`WHERE conversation_id = ? AND organization_id = ?` — the
        // sequence-window reads behind message edit/delete) bind the org
        // second, so take the placeholder order from the SQL.
        const orgPos = sql.indexOf("organization_id = ?");
        const convPos = sql.indexOf("conversation_id = ?");
        const convFirst = convPos !== -1 && orgPos !== -1 && convPos < orgPos;
        const orgIdx = convFirst ? 1 : 0;
        if (orgPos !== -1 && bindings[orgIdx]) {
          results = results.filter(
            (r) => r.organization_id === bindings[orgIdx]
          );
        }

        // Filter by seat_id = ? — resolved by placeholder ordinal so it composes
        // with the organization_id filter above (getApiKeysByOrg for a seat member).
        if (sql.includes("seat_id = ?")) {
          const before = sql.slice(0, sql.indexOf("seat_id = ?"));
          const ordinal = (before.match(/\?/g) ?? []).length;
          results = results.filter((r) => r.seat_id === bindings[ordinal]);
        }

        // Filter by conversation_id
        if (convPos !== -1) {
          const convIdx = convFirst ? 0 : orgPos !== -1 ? 1 : 0;
          results = results.filter(
            (r) => r.conversation_id === (bindings[convIdx] ?? bindings[0])
          );
        }

        // Keyset paging on id (`AND id > ?` / `AND id >= ?`), resolved by
        // placeholder ordinal — the export walks conversations this way
        // (engram#546).
        const keyset = sql.match(/\bid (>=?) \?/);
        if (keyset) {
          const before = sql.slice(0, keyset.index);
          const ordinal = (before.match(/\?/g) ?? []).length;
          const bound = bindings[ordinal] as string;
          const inclusive = keyset[1] === ">=";
          results = results.filter((r) =>
            inclusive ? String(r.id) >= bound : String(r.id) > bound
          );
        }

        if (/ORDER BY id ASC/i.test(sql)) {
          results = [...results].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        }

        // Keyset paging on rowid (`AND rowid > ?`), by placeholder ordinal
        // like the id keyset above: the content-integrity scan, the purge and
        // the chunk mover page this way (engram#561). A NULL bound matches
        // nothing, as in SQLite.
        const rowidKeyset = sql.match(/\browid > \?/);
        if (rowidKeyset) {
          const before = sql.slice(0, rowidKeyset.index);
          const ordinal = (before.match(/\?/g) ?? []).length;
          const bound = bindings[ordinal] == null ? NaN : Number(bindings[ordinal]);
          results = results.filter((r) => rowidOf(r) > bound);
        }
        const rowidOrder = sql.match(/ORDER BY rowid\b(\s+DESC\b)?/i);
        if (rowidOrder) {
          const sign = rowidOrder[1] ? -1 : 1;
          results = [...results].sort((a, b) => sign * (rowidOf(a) - rowidOf(b)));
        }

        // LIMIT ? OFFSET ? — bound as the last two parameters by every
        // paging query (list conversations, messages, audit log). Honouring
        // them lets tests tell a page apart from the whole table (engram#540).
        if (/LIMIT \? OFFSET \?\s*$/i.test(sql) && bindings.length >= 2) {
          const limit = Number(bindings[bindings.length - 2]);
          const offset = Number(bindings[bindings.length - 1]);
          if (Number.isFinite(limit) && Number.isFinite(offset)) {
            results = results.slice(offset, offset + limit);
          }
        } else if (/LIMIT \?\s*$/i.test(sql) && bindings.length >= 1) {
          const limit = Number(bindings[bindings.length - 1]);
          if (Number.isFinite(limit)) results = results.slice(0, limit);
        }

        // `SELECT rowid AS rid`: the cursor every rowid keyset page reads.
        if (/\browid AS rid\b/i.test(sql)) {
          results = results.map((r) => ({ ...r, rid: rowidOf(r) }));
        }

        return { results, success: true, meta: {} };
      }),
    };
  };

  return {
    prepare: (sql: string) => mockStatement(sql),
    exec: vi.fn(async (sql: string) => {
      // Execute raw SQL for setup — parse simple INSERT statements
      const statements = sql.split(";").filter((s) => s.trim());
      for (const stmt of statements) {
        const insertMatch = stmt.match(
          /INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i
        );
        if (insertMatch) {
          const cols = insertMatch[2].split(",").map((c) => c.trim());
          const vals = insertMatch[3].split(",").map((v) => {
            const trimmed = v.trim().replace(/^'|'$/g, "");
            // Coerce unquoted numeric values to numbers
            if (!v.trim().startsWith("'") && /^-?\d+(\.\d+)?$/.test(trimmed)) {
              return Number(trimmed);
            }
            return trimmed;
          });
          const row: Record<string, unknown> = {};
          cols.forEach((col, i) => (row[col] = vals[i]));
          addRow(insertMatch[1], row);
        }
        // Handle CREATE TABLE — just ignore
      }
      return { results: [], success: true, meta: {} };
    }),
    batch: vi.fn(async (stmts: Array<{ run: () => Promise<D1Result> }>) => {
      const results = [];
      for (const stmt of stmts) {
        results.push(await stmt.run());
      }
      return results;
    }),
    dump: vi.fn(),
  } as unknown as D1Database;
}

export function createMockEnv(db: D1Database) {
  // In-memory R2 mock so content write-then-read round-trips in tests.
  const r2store = new Map<string, string>();
  // Chunk-text copies (engram#384), a separate bucket like production.
  const chunkStore = new Map<string, string>();
  return {
    // Exposed so tests can assert what is actually left in the bucket,
    // rather than trusting that delete was called.
    __r2store: r2store,
    __chunkStore: chunkStore,
    // Bindings no test exercises, present so the returned object is a
    // complete Env. Without them, callers that spread this and cast to Env
    // (billing.test.ts, seats.test.ts) rely on TypeScript's comparability
    // rule tolerating three missing fields — which it stops doing as soon
    // as the rest of the shape gets closer to the real types.
    SELF: {} as Fetcher,
    DRAINER: {} as DurableObjectNamespace,
    CHUNK_MOVER: {} as DurableObjectNamespace,
    SUPABASE_ANON_KEY: "test-anon-key",
    DB: db,
    CONTENT: {
      // Honours the one precondition the code uses: `etagDoesNotMatch: "*"`,
      // create-only (engram#572). R2 refuses such a put when the key exists
      // and the binding resolves to null. Any other condition throws, so a
      // test can never pass on a precondition the mock ignored.
      put: vi.fn(async (key: string, val: unknown, opts?: R2PutOptions) => {
        if (opts?.onlyIf !== undefined) {
          const cond = opts.onlyIf as R2Conditional;
          if (cond instanceof Headers || Object.keys(cond).join() !== "etagDoesNotMatch" || cond.etagDoesNotMatch !== "*") {
            throw new Error(`mock R2 put: unmodelled onlyIf ${JSON.stringify(cond)}`);
          }
          if (r2store.has(key)) return null;
        }
        r2store.set(key, typeof val === "string" ? val : String(val));
        return {};
      }),
      get: vi.fn(async (key: string) => {
        const v = r2store.get(key);
        return v == null ? null : { text: async () => v };
      }),
      // Real R2 delete accepts a single key OR an array of up to 1000.
      // The mock must too, or batched deletes silently no-op in tests.
      delete: vi.fn(async (key: string | string[]) => {
        for (const k of Array.isArray(key) ? key : [key]) r2store.delete(k);
      }),
      // HEAD answers from the same store as get, so the content-integrity
      // scan (engram#541) sees exactly the objects a test put or deleted.
      head: vi.fn(async (key: string) => (r2store.has(key) ? { key } : null)),
      list: vi.fn(async () => ({ objects: [] })),
    } as unknown as R2Bucket,
    CHUNKS: {
      put: vi.fn(async (key: string, val: unknown) => {
        chunkStore.set(key, typeof val === "string" ? val : String(val));
        return {};
      }),
      get: vi.fn(async (key: string) => {
        const v = chunkStore.get(key);
        return v == null ? null : { text: async () => v };
      }),
      head: vi.fn(async (key: string) => {
        const v = chunkStore.get(key);
        return v == null ? null : { key, size: v.length };
      }),
      delete: vi.fn(async (key: string | string[]) => {
        for (const k of Array.isArray(key) ? key : [key]) chunkStore.delete(k);
      }),
      // Prefix listing, sorted like R2, so the conversation sweep runs
      // against what a test actually stored.
      list: vi.fn(async (opts?: { prefix?: string; limit?: number }) => {
        const prefix = opts?.prefix ?? "";
        const limit = opts?.limit ?? 1000;
        const keys = [...chunkStore.keys()].filter((k) => k.startsWith(prefix)).sort();
        const page = keys.slice(0, limit);
        return {
          objects: page.map((key) => ({ key })),
          truncated: keys.length > limit,
          cursor: keys.length > limit ? page[page.length - 1] : undefined,
        };
      }),
    } as unknown as R2Bucket,
    AI: {
      run: vi.fn(async () => ({
        data: [[0.1, 0.2, 0.3]], // minimal fake embedding
      })),
    } as unknown as Ai,
    VECTORIZE: {
      query: vi.fn(async () => ({ matches: [] })),
      upsert: vi.fn(async () => ({ count: 0 })),
      deleteByIds: vi.fn(async () => ({ count: 0 })),
      describe: vi.fn(async () => ({})),
      insert: vi.fn(async () => ({ count: 0 })),
      getByIds: vi.fn(async () => []),
    } as unknown as VectorizeIndex,
  };
}
