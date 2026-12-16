import { ftsRowid, orgFtsToken } from "@getengram/db";
import { mapConcurrent } from "../utils/map-concurrent.js";
import { loadChunkTexts } from "./chunk-store.js";
import { bodyFitsItsMark } from "./content-store.js";
import { chunkMoverName, databaseNamed } from "./shards.js";
import type { Env } from "../types.js";

/**
 * Moving one organization's data to another database (engram#394 step 4).
 *
 * An operator drives it from the admin routes, one step per call:
 *
 *   start   the catalog records the target (moving_to) and the source starts
 *           recording which of the organization's rows change
 *           (org_move_watch / org_move_changes, migration 0060). The
 *           organization stays online.
 *   copy    page by page, table by table, source rows into the target,
 *           while the organization keeps working. Idempotent: a page
 *           copied twice changes nothing.
 *   pause   catalog state 'moving': the organization's reads and writes get
 *           a retryable 503 (OrgMovingError) until the move ends.
 *   catchup copy again each row recorded as changed since start, or delete
 *           it from the target if it is gone. Allowed before pause too, to
 *           keep the backlog short; after pause, run it until nothing is
 *           left.
 *   verify  nothing is left to catch up, every table's row count matches,
 *           and every target chunk has a keyword index reference.
 *   finish  after a minute, seal the source against writes, including
 *           requests already past the catalog. Verify again before naming
 *           the target, state 'live', and moved_from the source. Leave the
 *           old copy sealed for at least a week as the way back.
 *   resume  return to online copying without discarding either copy.
 *   abort   before finish: back to 'live' in the source at once, then drops
 *           what was copied; a large copy takes drop calls to finish.
 *   drop    a week after finish: deletes the old copy, a page at a time.
 *           Refuses while it holds anything the live copy may not have.
 *
 * Only drop deletes a source row, and only an old copy nothing reads. Vectors and R2 objects are keyed by
 * ids that do not change, so they need nothing. The account row and its
 * counters stay in the main database throughout.
 */

/**
 * The per-organization tables, parents before children so the target's
 * foreign keys hold at every page. chunks_fts_v2 is not copied: it is a
 * contentless index, rebuilt from each chunk's text as the chunks land.
 */
export const MOVED_TABLES = [
  "conversations",
  "messages",
  "conversation_chunks",
  "conversation_tags",
  "message_revisions",
  "reindex_kept",
  "secrets_vault",
] as const;
export type MovedTable = (typeof MOVED_TABLES)[number];

export const COPY_PAGE = 50;
/** The most rows one copy call takes; three statements a chunk stay well inside a batch. */
export const COPY_PAGE_MAX = 200;
/** Changes one catchup call replays. Kept under D1's 100 bound values for the IN lists. */
export const CATCH_UP_PAGE = 90;

/**
 * The parent each child row needs in the target first (foreign keys), and
 * takes its rows along when it is deleted (ON DELETE CASCADE).
 */
export const PARENT: Partial<Record<MovedTable, { column: string; table: MovedTable }>> = {
  messages: { column: "conversation_id", table: "conversations" },
  conversation_chunks: { column: "conversation_id", table: "conversations" },
  message_revisions: { column: "message_id", table: "messages" },
  reindex_kept: { column: "conversation_id", table: "conversations" },
  secrets_vault: { column: "conversation_id", table: "conversations" },
};

export class MoveError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 409,
  ) {
    super(message);
    this.name = "MoveError";
  }
}

/**
 * Only one admin operation may be using a move's source and target at a
 * time. In particular a slow copy cannot still be writing to the target
 * when finish makes it live, or abort clears it. Acquire before resolving
 * the route. If an isolate dies, fail closed until an operator has checked
 * that the owning invocation is gone, never steal the lock on a timer.
 */
export async function withMoveCommand<T>(
  db: D1Database,
  org: string,
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  const token = crypto.randomUUID();
  const claim = await db.prepare(
    "INSERT OR IGNORE INTO org_move_commands (organization_id, token, operation) VALUES (?, ?, ?)",
  ).bind(org, token, operation).run();
  if (claim.meta.changes !== 1) throw new MoveError("another move step is still active for this organization");
  try {
    return await run();
  } finally {
    // If cleanup fails after the switch, report the successful operation.
    // The leftover claim blocks further steps for this account until reviewed.
    try {
      await db.prepare("DELETE FROM org_move_commands WHERE organization_id = ? AND token = ?").bind(org, token).run();
    } catch {
      console.error(`[org-move] failed to release ${operation} claim ${token}; check the route and claim before retrying`);
    }
  }
}

interface CatalogRow {
  binding: string;
  state: string;
  moving_to: string | null;
  moved_from: string | null;
  updated_at: string;
}

export interface Move {
  org: string;
  from: string;
  to: string;
  source: D1Database;
  target: D1Database;
  /** State 'moving': the organization is offline until the move ends. */
  paused: boolean;
  /** When the catalog row last changed: the pause, for a paused move. */
  since: string;
}

async function catalog(env: Env, org: string): Promise<CatalogRow | null> {
  return env.DB.prepare("SELECT binding, state, moving_to, moved_from, updated_at FROM org_databases WHERE organization_id = ?")
    .bind(org)
    .first<CatalogRow>();
}

function bound(env: Env, binding: string): D1Database {
  const db = databaseNamed(env, binding);
  if (!db) throw new MoveError(`database ${binding} is not bound to this worker`, 400);
  return db;
}

function moveOf(env: Env, org: string, row: CatalogRow & { moving_to: string }): Move {
  return {
    org,
    from: row.binding,
    to: row.moving_to,
    source: bound(env, row.binding),
    target: bound(env, row.moving_to),
    paused: row.state === "moving",
    since: row.updated_at,
  };
}

/** The move in progress for `org`, or a MoveError saying why there is none. */
export async function currentMove(env: Env, org: string): Promise<Move> {
  const row = await catalog(env, org);
  if (!row?.moving_to) throw new MoveError(`organization ${org} is not being moved`);
  if (row.binding === row.moving_to || row.moved_from) throw new MoveError("invalid move route; check the catalog");
  return moveOf(env, org, row as CatalogRow & { moving_to: string });
}

/**
 * Record where the organization is going and start recording, in the
 * source, which of its rows change. It stays online: copy runs alongside
 * its own reads and writes, and pause takes it offline only for the
 * catchup at the end.
 */
export async function startMove(env: Env, org: string, to: string): Promise<Move> {
  const target = bound(env, to);
  const account = await env.DB.prepare("SELECT deleted_at FROM organizations WHERE id = ?")
    .bind(org)
    .first<{ deleted_at: string | null }>();
  if (!account) throw new MoveError(`no organization ${org}`, 404);
  if (account.deleted_at !== null) throw new MoveError(`organization ${org} is deleted`);
  const row = await catalog(env, org);
  const from = row?.binding ?? "DB";
  if (row?.moving_to) {
    if (row.moving_to === to) return moveOf(env, org, row as CatalogRow & { moving_to: string });
    throw new MoveError(`organization ${org} is already moving to ${row.moving_to}`);
  }
  if (row && row.state !== "live") throw new MoveError(`organization ${org} is in state ${row.state}`);
  if (from === to) throw new MoveError(`organization ${org} is already in ${to}`);
  if (row?.moved_from) {
    throw new MoveError(`the copy left in ${row.moved_from} by the last move is still there; drop it first`);
  }
  const source = bound(env, from);
  // A target that already holds rows of this organization is left over
  // from an earlier move; copying over it would hide what changed since.
  for (const table of MOVED_TABLES) {
    const left = await target
      .prepare(`SELECT 1 AS x FROM ${table} WHERE organization_id = ? LIMIT 1`)
      .bind(org)
      .first();
    if (left) throw new MoveError(`${to} already holds ${table} rows of ${org}; clear them first`);
  }
  // Watch before the catalog names the target, so no change made while
  // the copy runs goes unrecorded. A log left by an abandoned attempt is
  // cleared: nothing reached the target from it.
  await source.batch([
    source.prepare("DELETE FROM org_move_changes WHERE organization_id = ?").bind(org),
    source.prepare("INSERT OR IGNORE INTO org_move_watch (organization_id) VALUES (?)").bind(org),
  ]);
  await env.DB.prepare(
    `INSERT INTO org_databases (organization_id, binding, state, moving_to, updated_at)
     VALUES (?, ?, 'live', ?, datetime('now'))
     ON CONFLICT (organization_id) DO UPDATE SET moving_to = excluded.moving_to, updated_at = datetime('now')`,
  )
    .bind(org, from, to)
    .run();
  return currentMove(env, org);
}

/**
 * Take the organization offline for the end of the move: its reads and
 * writes get a retryable 503 until finish or abort. Requests already past
 * the catalog check may still be writing; their changes are recorded like
 * any other, so wait a minute, then catch up until nothing is left (finish
 * refuses sooner).
 */
export async function pauseMove(env: Env, org: string): Promise<Move> {
  const move = await currentMove(env, org);
  if (move.paused) return move;
  const watch = await move.source.prepare("SELECT sealed FROM org_move_watch WHERE organization_id = ?").bind(org).first<{ sealed: number }>();
  if (watch?.sealed !== 0) throw new MoveError("source change watch missing or already sealed");
  const r = await env.DB.prepare(
    `UPDATE org_databases SET state = 'moving', updated_at = datetime('now')
      WHERE organization_id = ? AND state = 'live' AND binding = ? AND moving_to = ? AND moved_from IS NULL
        AND NOT EXISTS (SELECT 1 FROM org_move_writers WHERE organization_id = ?)
        AND EXISTS (SELECT 1 FROM organizations WHERE id = ? AND deleted_at IS NULL)`,
  )
    .bind(org, move.from, move.to, org, org)
    .run();
  if ((r.meta.changes ?? 0) !== 1) throw new MoveError(`organization ${org} has active writes or changed while pausing; try again`);
  return currentMove(env, org);
}

/**
 * Restore access on the source without discarding the destination. Keep
 * recording changes so a failed verification can be investigated online.
 * The source becomes writable before traffic resumes, never afterward.
 */
export async function resumeMove(env: Env, org: string): Promise<Move> {
  const move = await currentMove(env, org);
  if (!move.paused) return move;
  const watch = await move.source.prepare(
    "UPDATE org_move_watch SET sealed = 0 WHERE organization_id = ? RETURNING sealed",
  ).bind(org).first<{ sealed: number }>();
  if (watch?.sealed !== 0) throw new MoveError("source change watch missing; abort the move instead");
  const restored = await env.DB.prepare(
    `UPDATE org_databases SET state = 'live', updated_at = datetime('now')
      WHERE organization_id = ? AND binding = ? AND state = 'moving' AND moving_to = ?
        AND moved_from IS NULL AND updated_at = ?`,
  ).bind(org, move.from, move.to, move.since).run();
  if (restored.meta.changes !== 1) throw new MoveError("route changed while resuming; check the catalog");
  return currentMove(env, org);
}

/** Stop recording changes for `org` in `source` and forget the ones recorded. */
async function stopWatching(source: D1Database, org: string): Promise<void> {
  await source.batch([
    source.prepare("DELETE FROM org_move_watch WHERE organization_id = ?").bind(org),
    source.prepare("DELETE FROM org_move_changes WHERE organization_id = ?").bind(org),
  ]);
}

const columnCache = new Map<string, string[]>();

async function columns(db: D1Database, table: MovedTable): Promise<string[]> {
  const hit = columnCache.get(table);
  if (hit) return hit;
  const rows = await db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").bind(table).all<{ name: string }>();
  const names = (rows.results ?? []).map((r) => r.name);
  if (names.length === 0) throw new Error(`no columns for ${table}`);
  columnCache.set(table, names);
  return names;
}

export interface CopyPage {
  table: MovedTable;
  copied: number;
  /**
   * Rows left out because their parent is not in the target: it was
   * created after its own table was copied, so it and they were recorded
   * as changes and catchup brings them.
   */
  waiting: number;
  /** Chunks whose text could not be read, so they are not in the keyword index yet. */
  unindexed: number;
  nextAfter: number;
  done: boolean;
}

/**
 * Copy one page of `table` (rows of the organization after source rowid
 * `after`) into the target. Ignore duplicate keys, so a page copied twice, or a
 * row already there, is left as it is. A chunk is indexed for keyword
 * search in the same batch as its row; one whose text cannot be read lands
 * with fts_rowid NULL, which verify reports and /admin/backfill-fts?db=
 * fills once the text is back.
 */
export async function copyPage(
  env: Env,
  move: Move,
  table: MovedTable,
  after: number,
  limit = COPY_PAGE,
): Promise<CopyPage> {
  const cols = await columns(move.target, table);
  const list = cols.join(", ");
  const rows = await move.source
    .prepare(`SELECT rowid AS _rid, ${list} FROM ${table} WHERE organization_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
    .bind(move.org, after, limit)
    .all<Record<string, unknown> & { _rid: number }>();
  if (!rows?.success || !Array.isArray(rows.results)) throw new MoveError(`could not read ${table} from ${move.from}`);
  const fetched = rows.results;
  if (fetched.length === 0) return { table, copied: 0, waiting: 0, unindexed: 0, nextAfter: after, done: true };
  const page = await withParents(move, table, fetched);

  const { stmts, unindexed } = await rowWrites(env, move, table, cols, page, "ignore");
  await writePage(move, stmts);
  return {
    table,
    copied: page.length,
    waiting: fetched.length - page.length,
    unindexed: unindexed.length,
    nextAfter: fetched[fetched.length - 1]._rid,
    done: fetched.length < limit,
  };
}

/** Split `values` into lists short enough for one statement's bound values. */
function lists<T>(values: T[], size = CATCH_UP_PAGE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

// Tags have no foreign key, but their key names a conversation just the same.
function copyParent(table: MovedTable) {
  return table === "conversation_tags" ? { table: "conversations" as const, column: "conversation_id" } : PARENT[table];
}

/** An absent parent can arrive later. Another organization's parent cannot. */
async function withParents<R extends Record<string, unknown>>(
  move: Move,
  table: MovedTable,
  rows: R[],
  arriving: Set<string> = new Set(),
): Promise<R[]> {
  const parent = copyParent(table);
  if (!parent) return rows;
  const wanted = [...new Set(rows.map((r) => String(r[parent.column])))].filter((id) => !arriving.has(id));
  const present = new Set(arriving);
  for (const ids of lists(wanted)) {
    const found = await move.target
      .prepare(`SELECT id, organization_id FROM ${parent.table} WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .all<{ id: string; organization_id: string }>();
    if (!found?.success || !Array.isArray(found.results)) throw new MoveError(`could not read parents in ${move.to}`);
    for (const r of found.results) {
      if (r.organization_id !== move.org) throw new MoveError(`${parent.table} parent belongs to another organization in ${move.to}`);
      present.add(r.id);
    }
  }
  return rows.filter((r) => present.has(String(r[parent.column])));
}

/**
 * Run each ownership check in the same D1 transaction as the writes. A
 * check before batch() would race other organizations using the target.
 * RAISE only works in triggers. SQLite evaluates CASE lazily, so invalid
 * JSON on the conflict branch aborts and rolls back the entire page.
 */
function refuseConflict(move: Move, query: string, ...values: unknown[]): D1PreparedStatement {
  return move.target.prepare(`SELECT CASE WHEN EXISTS (${query}) THEN json('ENGRAM_MOVE_CONFLICT') ELSE 1 END`).bind(...values);
}

async function writePage(move: Move, stmts: D1PreparedStatement[]): Promise<void> {
  if (!stmts.length) return;
  try {
    const result = await move.target.batch(stmts);
    if (result?.length !== stmts.length || result.some((r) => !r?.success)) {
      throw new MoveError(`incomplete write response from ${move.to}; retry this page`);
    }
  } catch (err) {
    if (err instanceof Error && /malformed JSON/i.test(err.message)) {
      throw new MoveError(`row, parent or keyword index conflict in ${move.to}; nothing written`);
    }
    throw err;
  }
}

/**
 * A 53-bit hash can collide. A posting is safe to replace only when this
 * chunk alone owns it. A contentless FTS row with no owner is not ours.
 * `claims` supplies (id, rid) from the incoming page or the rows to delete.
 */
function checkPostings(move: Move, claims: string, ...values: unknown[]): D1PreparedStatement {
  return refuseConflict(move, `
    SELECT 1 FROM (${claims}) AS claim
     WHERE EXISTS (SELECT 1 FROM conversation_chunks AS c INDEXED BY idx_chunks_fts_rowid
                    WHERE c.fts_rowid = claim.rid AND (c.id <> claim.id OR c.organization_id <> ?))
        OR (EXISTS (SELECT 1 FROM chunks_fts_v2 WHERE rowid = claim.rid)
            AND (NOT EXISTS (SELECT 1 FROM conversation_chunks AS c WHERE c.id = claim.id AND c.fts_rowid = claim.rid)
                 OR NOT EXISTS (SELECT 1 FROM chunks_fts_v2 WHERE rowid = claim.rid AND org MATCH ?)))`,
    ...values, move.org, orgFtsToken(move.org));
}

/** Bulk copy leaves existing rows and their postings alone. Catchup replaces both together. */
async function rowWrites(
  env: Env,
  move: Move,
  table: MovedTable,
  cols: string[],
  rows: Record<string, unknown>[],
  how: "ignore" | "upsert",
): Promise<{ stmts: D1PreparedStatement[]; unindexed: string[] }> {
  const stmts: D1PreparedStatement[] = [];
  const unindexed: string[] = [];
  if (!rows.length) return { stmts, unindexed };
  const key = table === "conversation_tags" ? "conversation_id" : "id";
  if (rows.some((r) => r.organization_id !== move.org || typeof r[key] !== "string")) {
    throw new MoveError(`invalid source row in ${table}`);
  }
  stmts.push(refuseConflict(move,
    `SELECT 1 FROM ${table} INDEXED BY sqlite_autoindex_${table}_1
      WHERE ${key} IN (SELECT value FROM json_each(?)) AND organization_id <> ?`,
    JSON.stringify(rows.map((r) => r[key])), move.org));
  const parent = copyParent(table);
  if (parent) {
    stmts.push(refuseConflict(move,
      `SELECT 1 FROM json_each(?) p WHERE NOT EXISTS
         (SELECT 1 FROM ${parent.table} WHERE id = p.value AND organization_id = ?)`,
      JSON.stringify([...new Set(rows.map((r) => r[parent.column]))]), move.org));
  }
  let texts: Map<string, string> | null = null;
  if (table === "conversation_chunks") {
    const claims = rows.map((r) => [r.id, ftsRowid(String(r.id))]);
    if (new Set(claims.map((c) => c[1])).size !== claims.length) throw new MoveError("keyword index collision within page");
    stmts.push(checkPostings(move,
      "SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS rid FROM json_each(?)", JSON.stringify(claims)));
    texts = await loadChunkTexts(
      env,
      rows.map((r) => ({
        id: String(r.id),
        conversation_id: String(r.conversation_id),
        chunk_text: String(r.chunk_text),
        chunk_encoding: (r.chunk_encoding as string | null) ?? null,
      })),
    );
  }
  const values = `(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
  const pk = table === "conversation_tags" ? "conversation_id, tag" : "id";
  const sql =
    how === "ignore"
      ? `INSERT INTO ${table} ${values} ON CONFLICT (${pk}) DO NOTHING`
      : `INSERT INTO ${table} ${values} ON CONFLICT (id) DO UPDATE SET ${cols
          .filter((c) => c !== "id" && c !== "organization_id")
          .map((c) => `${c} = excluded.${c}`)
          .join(", ")} WHERE ${table}.organization_id = excluded.organization_id`;
  for (const r of rows) {
    const bound = cols.map((c) => r[c] ?? null);
    if (texts) {
      const id = String(r.id);
      const rid = ftsRowid(id);
      const text = texts.get(id);
      bound[cols.indexOf("fts_rowid")] = text === undefined ? null : rid;
      if (how === "upsert") stmts.push(move.target.prepare("DELETE FROM chunks_fts_v2 WHERE rowid = ?").bind(rid));
      if (text === undefined) {
        unindexed.push(id);
      } else {
        // Test for an existing chunk before the bulk insert. A repeated
        // copy must not reindex an ignored row with different source text.
        const firstCopy = how === "ignore" ? " WHERE NOT EXISTS (SELECT 1 FROM conversation_chunks WHERE id = ?)" : "";
        stmts.push(move.target
          .prepare(`INSERT INTO chunks_fts_v2 (rowid, chunk_text, org) SELECT ?, ?, ?${firstCopy}`)
          .bind(rid, text, orgFtsToken(move.org), ...(firstCopy ? [id] : [])));
      }
    }
    stmts.push(move.target.prepare(sql).bind(...bound));
  }
  return { stmts, unindexed };
}

export interface CatchUp {
  /** Changes replayed by this call. */
  replayed: number;
  written: number;
  deleted: number;
  /** Rows whose parent is in neither copy; they stay recorded until it is. */
  waiting: number;
  unindexed: number;
  /** Changes still recorded after this call. */
  left: number;
  done: boolean;
}

/**
 * No rows can mean a delete. Ask for a count in the same read, including
 * for an empty page. A missing or truncated answer must never be taken
 * as permission to delete the target or acknowledge a change.
 */
async function replayRows<T>(move: Move, cols: string[], query: string, ...params: unknown[]): Promise<T[]> {
  const result = await move.source.prepare(
    `WITH page AS (SELECT ${cols.join(", ")} ${query})
     SELECT *, NULL AS _total FROM page
     UNION ALL SELECT ${cols.map(() => "NULL").join(", ")}, COUNT(*) FROM page`,
  ).bind(move.org, ...params).all<T & { _total: number | null }>();
  const rows = result?.results;
  if (!result?.success || !Array.isArray(rows) || rows.at(-1)?._total !== rows.length - 1) {
    throw new MoveError(`incomplete catchup read from ${move.from}; retry this page`);
  }
  return rows.slice(0, -1);
}

/**
 * Replay up to `limit` recorded changes, oldest first: each named row is
 * read from the source as it is now, and written to the target, or deleted
 * from it if the source no longer has it. A conversation's tags are
 * replaced whole. Deletes go first, children before parents, then writes,
 * parents before children. The changes replayed are then forgotten; any
 * recorded while this ran come later and are replayed by the next call.
 */
export async function catchUp(env: Env, move: Move, limit = CATCH_UP_PAGE): Promise<CatchUp> {
  const log = await replayRows<{ seq: number; table_name: MovedTable; row_key: string }>(
    move, ["seq", "table_name", "row_key"],
    "FROM org_move_changes WHERE organization_id = ? ORDER BY seq LIMIT ?", Math.min(limit, CATCH_UP_PAGE),
  );
  if (log.length === 0) return { replayed: 0, written: 0, deleted: 0, waiting: 0, unindexed: 0, left: 0, done: true };

  const keys = new Map<MovedTable, string[]>();
  for (const e of log) {
    const table = e.table_name;
    if (!MOVED_TABLES.includes(table) || !Number.isSafeInteger(e.seq) || typeof e.row_key !== "string") {
      throw new MoveError("unrecognized move change; nothing replayed");
    }
    const list = keys.get(table) ?? [];
    if (!list.includes(e.row_key)) list.push(e.row_key);
    keys.set(table, list);
  }

  const now = new Map<MovedTable, Record<string, unknown>[]>();
  const deletes: D1PreparedStatement[] = [];
  let deleted = 0;
  for (const table of [...MOVED_TABLES].reverse()) {
    const ids = keys.get(table);
    if (!ids) continue;
    const cols = await columns(move.target, table);
    const keyCol = table === "conversation_tags" ? "conversation_id" : "id";
    const marks = ids.map(() => "?").join(", ");
    const rows = await replayRows<Record<string, unknown>>(move, cols,
      `FROM ${table} INDEXED BY sqlite_autoindex_${table}_1 WHERE organization_id = ? AND ${keyCol} IN (${marks})`,
      ...ids);
    if (rows.some((r) => r.organization_id !== move.org || !ids.includes(String(r[keyCol])))) {
      throw new MoveError(`unexpected catchup row in ${table}`);
    }
    now.set(table, rows);
    // Tags: drop the conversation's tags and write them again below.
    const gone = table === "conversation_tags" ? ids : ids.filter((id) => !rows.some((r) => r.id === id));
    if (gone.length === 0) continue;
    const gmarks = gone.map(() => "?").join(", ");
    const victims = `${table} INDEXED BY sqlite_autoindex_${table}_1 WHERE organization_id = ? AND ${keyCol} IN (${gmarks})`;
    // Deletes run children first. Never let a parent cascade erase an
    // unrelated child or bypass a chunk's separate FTS cleanup.
    for (const [child, parent] of Object.entries(PARENT)) {
      if (parent.table === table) {
        deletes.push(refuseConflict(move, `SELECT 1 FROM ${child} WHERE ${parent.column} IN (SELECT id FROM ${victims})`,
          move.org, ...gone));
      }
    }
    if (table === "conversation_chunks") {
      const claims = `SELECT id, fts_rowid AS rid FROM ${victims} AND fts_rowid IS NOT NULL`;
      deletes.push(
        checkPostings(move, claims, move.org, ...gone),
        move.target.prepare(`DELETE FROM chunks_fts_v2 WHERE rowid IN (SELECT rid FROM (${claims}))`).bind(move.org, ...gone),
      );
    }
    deletes.push(move.target.prepare(`DELETE FROM ${victims}`).bind(move.org, ...gone));
    if (table !== "conversation_tags") deleted += gone.length;
  }

  const writes: D1PreparedStatement[] = [];
  let written = 0;
  let waiting = 0;
  let unindexed = 0;
  const arriving = new Map<MovedTable, Set<string>>();
  const keep = new Set<string>();
  for (const table of MOVED_TABLES) {
    const rows = now.get(table);
    if (!rows || rows.length === 0) continue;
    const parent = copyParent(table);
    const ready = await withParents(move, table, rows, parent ? arriving.get(parent.table) : undefined);
    waiting += rows.length - ready.length;
    const key = table === "conversation_tags" ? "conversation_id" : "id";
    const done = new Set(ready.map((r) => String(r[key])));
    arriving.set(table, done);
    const cols = await columns(move.target, table);
    const w = await rowWrites(env, move, table, cols, ready, table === "conversation_tags" ? "ignore" : "upsert");
    writes.push(...w.stmts);
    written += ready.length;
    unindexed += w.unindexed.length;
    // Retry missing parents and unreadable chunks, even if their source
    // rows never change again. Tags are recorded by conversation id.
    for (const row of rows) {
      if (!done.has(String(row[key]))) keep.add(`${table}\u0000${row[key]}`);
    }
    for (const id of w.unindexed) keep.add(`${table}\u0000${id}`);
  }
  await writePage(move, [...deletes, ...writes]);
  const forget = log.filter((e) => !keep.has(`${e.table_name}\u0000${e.row_key}`)).map((e) => e.seq);
  for (const seqs of lists(forget)) {
    await move.source
      .prepare(`DELETE FROM org_move_changes WHERE organization_id = ? AND seq IN (${seqs.map(() => "?").join(", ")})`)
      .bind(move.org, ...seqs)
      .run();
  }
  const left = await pendingChanges(move);
  return { replayed: forget.length, written, deleted, waiting, unindexed, left, done: left === 0 };
}

// An empty result for COUNT(*) is a failed read. Treating it as zero
// would let two missing answers, or an unread log, pass verification.
async function requiredCount(statement: D1PreparedStatement): Promise<number> {
  const row = await statement.first<{ n: number }>();
  if (!row || !Number.isSafeInteger(row.n) || row.n < 0) throw new MoveError("move count unavailable; retry verification");
  return row.n;
}

async function pendingChanges(move: Move): Promise<number> {
  return requiredCount(move.source.prepare("SELECT COUNT(*) AS n FROM org_move_changes WHERE organization_id = ?").bind(move.org));
}

export interface Verification {
  ok: boolean;
  tables: Record<MovedTable, { source: number; target: number }>;
  unindexed: number;
  /** Changes recorded in the source and not yet caught up. */
  pending: number;
  problems: string[];
}

/** Compare the two copies. `ok` (and a paused move) is what finish requires. */
export async function verifyMove(move: Move): Promise<Verification> {
  const count = (db: D1Database, table: MovedTable) =>
    requiredCount(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ?`).bind(move.org));
  const tables = {} as Verification["tables"];
  const problems: string[] = [];
  for (const table of MOVED_TABLES) {
    const [source, target] = [await count(move.source, table), await count(move.target, table)];
    tables[table] = { source, target };
    if (source !== target) problems.push(`${table}: ${source} in ${move.from}, ${target} in ${move.to}`);
  }
  const unindexed = await requiredCount(move.target
    .prepare("SELECT COUNT(*) AS n FROM conversation_chunks WHERE organization_id = ? AND fts_rowid IS NULL")
    .bind(move.org));
  if (unindexed > 0) problems.push(`${unindexed} chunk(s) in ${move.to} are not in the keyword index`);
  const pending = await pendingChanges(move);
  if (pending > 0) problems.push(`${pending} change(s) in ${move.from} are not caught up yet`);
  return { ok: problems.length === 0, tables, unindexed, pending, problems };
}

// A grace period for requests in flight. Correctness comes from the
// source database rejecting writes after the seal, not from this timeout.
export const PAUSE_SETTLE_SECONDS = 60;

/**
 * Tell the target's chunk walker where the organization's rows begin. Its
 * nightly clear starts where the last one ended, and these rows can be
 * below that: it stepped over them while they were arriving, or they were
 * given row numbers that deleted rows had before. Told before the switch,
 * so a walker that does not answer stops the move there, not after.
 */
async function announceRows(env: Env, move: Move): Promise<void> {
  const first = await move.target
    .prepare(
      "SELECT rowid AS rid FROM conversation_chunks INDEXED BY idx_chunks_org WHERE organization_id = ? ORDER BY rowid LIMIT 1",
    )
    .bind(move.org)
    .first<{ rid: number }>();
  if (!first) return;
  const walker = env.CHUNK_MOVER.get(env.CHUNK_MOVER.idFromName(chunkMoverName(move.to)));
  const res = await walker.fetch(`https://do/arrived?db=${encodeURIComponent(move.to)}&from=${first.rid}`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new MoveError(`not finished, the chunk walker of ${move.to} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

/** Point the catalog at the target, after verifying once more. */
export async function finishMove(
  env: Env,
  org: string,
  now: Date = new Date(),
): Promise<Verification & { home: string; late: number }> {
  const move = await currentMove(env, org);
  if (!move.paused) throw new MoveError(`organization ${org} is still online; pause it and catch up first`);
  const wait = PAUSE_SETTLE_SECONDS - (now.getTime() - Date.parse(`${move.since.replace(" ", "T")}Z`)) / 1000;
  if (!(wait <= 0)) {
    throw new MoveError(
      `organization ${org} was paused less than a minute ago, and a save from before that may still land; catch up again and finish in ${Math.ceil(wait)} seconds`,
    );
  }
  // This one statement is the boundary: every earlier change is in the
  // log and every later write on this database rolls back. A missing watch
  // means there is no reliable record of changes. Never synthesize one here.
  // Retrying finish, replaying the log and aborting a sealed move are safe.
  const sealed = await move.source.prepare(
    "UPDATE org_move_watch SET sealed = 1 WHERE organization_id = ? RETURNING sealed",
  ).bind(org).first<{ sealed: number }>();
  if (sealed?.sealed !== 1) throw new MoveError("not finished, the source change watch is missing");
  const v = await verifyMove(move);
  if (!v.ok) throw new MoveError(`not finished, the copies differ: ${v.problems.join("; ")}`);
  await announceRows(env, move);
  const flipped = await env.DB.prepare(
    `UPDATE org_databases SET binding = ?, state = 'live', moving_to = NULL, moved_from = ?, updated_at = datetime('now')
      WHERE organization_id = ? AND state = 'moving' AND moving_to = ?
        AND binding = ? AND updated_at = ? AND moved_from IS NULL
        AND NOT EXISTS (SELECT 1 FROM org_move_writers WHERE organization_id = ?)
        AND EXISTS (SELECT 1 FROM organizations WHERE id = ? AND deleted_at IS NULL)`,
  )
    .bind(move.to, move.from, org, move.to, move.from, move.since, org, org)
    .run();
  if ((flipped.meta.changes ?? 0) !== 1) throw new MoveError(`organization ${org} changed while finishing; nothing flipped`);
  // Nothing after the switch may fail and make it look as if it did not happen.
  return { ...v, home: move.to, late: v.pending };
}

/** How long the old copy stays after a move, as the way back. */
export const KEEP_OLD_COPY_DAYS = 7;

/** Pages one abort call deletes; the rest of a large copy takes drop calls. */
const ABORT_PAGES = 20;

/**
 * Give up a move before finish. The organization is let back in where it was
 * first (if it was paused), and only then does the half-made copy go: a
 * large one takes longer to delete than one call may, and nobody should wait
 * for that. What this call does not get to is an old copy like any other,
 * except that there is no reason to keep it a week: drop takes it from
 * there. The source rows were never touched.
 */
export async function abortMove(
  env: Env,
  org: string,
  pages = ABORT_PAGES,
): Promise<{ home: string; dropped: number; done: boolean; next?: string }> {
  const move = await currentMove(env, org);
  if (move.from === move.to || move.source === move.target) {
    throw new MoveError("cannot discard the live database");
  }
  // A failed finish can leave the paused source sealed. Release it before
  // routing traffic back. Keep recording until the catalog update succeeds.
  if (move.paused) {
    await move.source.prepare("UPDATE org_move_watch SET sealed = 0 WHERE organization_id = ?").bind(org).run();
  }
  const row = await env.DB.prepare(
    `UPDATE org_databases SET state = 'live', moving_to = NULL, moved_from = ?, updated_at = datetime('now', ?)
      WHERE organization_id = ? AND binding = ? AND moving_to = ? AND moved_from IS NULL AND state = ? AND updated_at = ?
      RETURNING binding, state, moving_to, moved_from, updated_at`,
  )
    .bind(move.to, `-${KEEP_OLD_COPY_DAYS} days`, org, move.from, move.to, move.paused ? "moving" : "live", move.since)
    .first<CatalogRow>();
  if (!row) throw new MoveError(`organization ${org} changed while aborting; nothing aborted`);
  await stopWatching(move.source, org);
  let dropped = 0;
  for (let i = 0; i < pages; i++) {
    const page = await dropPage(env, org, row, "abort");
    dropped += page.deleted;
    if (page.done) return { home: move.from, dropped, done: true };
  }
  return { home: move.from, dropped, done: false, next: "drop until done" };
}

/**
 * The most rows one drop call deletes. Each call is one transaction, and the
 * database answers nobody else until it ends. A chunk's keyword entry makes
 * the index rewrite parts of itself as it goes, so 200 of them at once took
 * seconds; 25 take a moment.
 */
export const DROP_PAGE: Record<MovedTable, number> = {
  conversations: 200,
  messages: 500,
  conversation_chunks: 25,
  conversation_tags: 200,
  message_revisions: 200,
  reindex_kept: 200,
  secrets_vault: 200,
};

/**
 * The tables whose rows exist nowhere else, each with the columns that name
 * a row and what it belonged to. A row the live copy does not have is
 * explained by a delete of one of these. Chunks and tags are not here: a
 * chunk is cut again, under another id, when its conversation is indexed
 * again, and tags are replaced whole.
 */
const ORIGINALS: Partial<Record<MovedTable, readonly string[]>> = {
  conversations: ["id"],
  messages: ["id", "conversation_id"],
  message_revisions: ["id", "message_id", "conversation_id"],
  reindex_kept: ["id", "message_id", "conversation_id"],
  secrets_vault: ["id", "message_id", "conversation_id"],
};
/** The tables whose rows say how their text is stored (services/content-store.ts). */
const BODIES: ReadonlySet<MovedTable> = new Set(["messages", "message_revisions"]);
const LOGGED_DELETES = ["conversation.delete", "conversation.retention_purge", "message.delete"];

export interface DropPage {
  from: string;
  /** Rows deleted by this call, all of one table. */
  deleted: number;
  done: boolean;
}

export interface DropOptions {
  now?: Date;
  /** Fewer rows than a page's usual size. */
  limit?: number;
  /** The highest late change an operator has looked at. */
  seen?: number;
  /** Rows only the old copy has that an operator has looked at and lets go. */
  gone?: string[];
}

/**
 * Delete one page of the copy a finished move left behind, children before
 * parents, keyword index entries with their chunks. Refuses before the
 * week is up, while a move is under way, or when the copy is where the
 * catalog now reads from. Once nothing is left, moved_from is cleared. Call
 * until done.
 *
 * This is the one step that cannot be taken back, so it also refuses:
 *  - when something was written to the copy after the switch, unless it is
 *    `seen`: the live copy may not have it;
 *  - when a row on the page is not in the live copy and no delete of it is
 *    in the audit log, unless it is named in `gone`;
 *  - when the live copy marks a body another way than this one, and than it
 *    is stored, unless it is named in `gone`: this mark says how to read it;
 *  - when another organization's rows hang on a row of the page: the
 *    database would delete them with it.
 */
export async function dropOldCopy(env: Env, org: string, opts: DropOptions = {}): Promise<DropPage> {
  const now = opts.now ?? new Date();
  const row = await catalog(env, org);
  if (!row?.moved_from) throw new MoveError(`organization ${org} has no old copy to drop`);
  if (row.state !== "live" || row.moving_to) throw new MoveError(`organization ${org} is being moved`);
  if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit < 1)) throw new MoveError("invalid page size", 400);
  if (opts.seen !== undefined && (!Number.isSafeInteger(opts.seen) || opts.seen < 0)) throw new MoveError("invalid seen", 400);
  const finished = Date.parse(`${row.updated_at.replace(" ", "T")}Z`);
  if (!Number.isFinite(finished)) throw new MoveError("the old copy has no valid switch time");
  const keepUntil = finished + KEEP_OLD_COPY_DAYS * 86_400_000;
  if (!(now.getTime() >= keepUntil)) {
    throw new MoveError(`the old copy stays until ${new Date(keepUntil).toISOString()}`);
  }
  return dropPage(env, org, row, opts);
}

/**
 * For the account purge (cron/purge-deleted.ts): the copy a finished move
 * left behind is the deleted organization's data too, so it goes without
 * waiting out the week. Deletes up to `rows` rows and the page they end in;
 * true once none is left (or there never was one). The live copy is the
 * purge's own job. Throws while a move is still open: its half-made copy
 * would be left in the target with nothing pointing at it.
 */
export async function eraseOldCopy(env: Env, org: string, rows: number): Promise<boolean> {
  const row = await catalog(env, org);
  if (row?.moving_to) {
    throw new MoveError(`organization ${org} is still being moved to ${row.moving_to}; abort the move, then it can be erased`);
  }
  if (!row?.moved_from) return true;
  for (let deleted = 0; deleted < rows; ) {
    const page = await dropPage(env, org, row, "erase");
    if (page.done) return true;
    deleted += page.deleted;
  }
  return false;
}

type OldRow = Record<string, string | number | null> & { rid: number };
type LiveRow = { id: string; content: string; content_encoding: string | null };
const OLD_ROUTE = "organization_id = ? AND binding = ? AND moved_from = ? AND updated_at = ? AND state = 'live' AND moving_to IS NULL";

/** A legacy copy may still be receiving writes. Acknowledgements never cover a future change. */
async function checkedThrough(old: D1Database, org: string, home: string, seen = 0): Promise<number> {
  const through = seen
    ? (await old.prepare("SELECT MAX(seq) AS n FROM org_move_changes WHERE organization_id = ? AND seq <= ?")
        .bind(org, seen).first<{ n: number | null }>())?.n ?? 0
    : 0;
  const late = (await old.prepare(
    "SELECT seq, table_name, row_key FROM org_move_changes WHERE organization_id = ? AND seq > ? ORDER BY seq LIMIT 20",
  ).bind(org, through).all<{ seq: number; table_name: string; row_key: string }>()).results;
  if (late.length > 0) {
    throw new MoveError(
      `nothing dropped: the old copy changed after the switch, and ${home} may not have it. Compare these, then pass seen: ${late[late.length - 1].seq}. ${late.map((l) => `${l.table_name} ${l.row_key}`).join(", ")}`,
    );
  }
  return through;
}

/**
 * Every page, including abort and account erasure, must still own the same
 * rows and have no dependents at deletion time. Only a normal drop (opts)
 * additionally requires the live copy and late-write checks.
 */
async function dropPage(env: Env, org: string, row: CatalogRow, mode: DropOptions | "abort" | "erase"): Promise<DropPage> {
  const opts = typeof mode === "string" ? undefined : mode;
  const from = row.moved_from;
  if (!from || row.state !== "live" || row.moving_to) throw new MoveError(`organization ${org} has no inactive copy`);
  const old = bound(env, from);
  const live = bound(env, row.binding);
  if (from === row.binding || old === live) {
    throw new MoveError(`the old copy is in ${row.binding}, where ${org} is read from; nothing dropped`);
  }
  const through = typeof mode === "string" ? mode : await checkedThrough(old, org, row.binding, mode.seen);
  for (const table of [...MOVED_TABLES].reverse()) {
    const originals = ORIGINALS[table];
    const keys = originals ?? (table === "conversation_tags" ? ["conversation_id", "tag"] : ["id", "conversation_id", "fts_rowid"]);
    const fields = BODIES.has(table) ? [...keys, "content_encoding"] : keys;
    const result = await old
      .prepare(`SELECT rowid AS rid, ${fields.join(", ")} FROM ${table} WHERE organization_id = ? LIMIT ?`)
      .bind(org, Math.min(opts?.limit ?? DROP_PAGE[table], DROP_PAGE[table]))
      .all<OldRow>();
    if (!result?.success || !Array.isArray(result.results)) throw new MoveError(`could not read ${table} in ${from}`);
    const rows = result.results;
    if (rows.length === 0) continue;
    if (rows.some((r) => !Number.isSafeInteger(r.rid) || fields.some((key) => r[key] === undefined))) {
      throw new MoveError(`incomplete page of ${table} in ${from}; nothing dropped`);
    }
    if (opts && originals) {
      const there = await liveRows(live, org, table, originals, rows);
      const refuse = (ids: string[], why: string) => {
        const left = ids.filter((id) => !opts.gone?.includes(id));
        if (left.length === 0) return;
        throw new MoveError(
          `nothing dropped: ${left.length} of these ${rows.length} ${table} rows ${why}, then name the ones that may go in gone: ${left.slice(0, 20).join(", ")}`,
        );
      };
      refuse(await onlyHere(env, org, row.updated_at, table, rows, there), `are not in ${row.binding} and no delete of them is logged. Look at them`);
      if (BODIES.has(table)) {
        refuse(await misreadThere(env, rows, there), `have text that ${row.binding} does not mark the way it is stored. Compare content_encoding`);
      }
    }
    await deleteCheckedPage(env, org, old, row, through, { table, fields, rows });
    return { from, deleted: rows.length, done: false };
  }
  await deleteCheckedPage(env, org, old, row, through);
  return { from, deleted: 0, done: true };
}

/**
 * The watch doubles as a transaction-local gate. Remove it only if every
 * check still passes, suppressing this batch's own change triggers. Every
 * delete requires the open gate. Reseal before commit, except when all
 * seven tables are empty. Failure mid-batch rolls the whole page back.
 */
async function deleteCheckedPage(
  env: Env,
  org: string,
  old: D1Database,
  row: CatalogRow,
  through: number | "abort" | "erase",
  page?: { table: MovedTable; fields: readonly string[]; rows: OldRow[] },
): Promise<void> {
  const route = [org, row.binding, row.moved_from, row.updated_at];
  // The purge can be a long job. Recheck the same expiry condition on
  // each page in case this account was restored after the job began.
  const current = through === "erase" ?
    `${OLD_ROUTE} AND EXISTS (SELECT 1 FROM organizations WHERE id = org_databases.organization_id AND deleted_at < datetime('now', '-30 days'))` :
    OLD_ROUTE;
  const checks: string[] = [];
  const args: unknown[] = [org];
  if (row.moved_from === "DB") {
    checks.push(`EXISTS (SELECT 1 FROM org_databases WHERE ${current})`);
    args.push(...route);
  } else {
    // The per-org command lock serializes moves across databases.
    if (!(await env.DB.prepare(`SELECT 1 AS x FROM org_databases WHERE ${current}`).bind(...route).first())) {
      throw new MoveError(`organization ${org} changed while dropping; nothing dropped`);
    }
  }
  if (typeof through === "number") {
    checks.push("NOT EXISTS (SELECT 1 FROM org_move_changes WHERE organization_id = ? AND seq > ?)");
    args.push(org, through);
  }
  if (page) {
    const { table, fields, rows } = page;
    // Drive the lookup from the small page by rowid. A tenant predicate
    // alone can make SQLite walk the whole account once per page.
    const match = fields.map((key, i) => `t.${key} IS json_extract(j.value, '$[${i + 1}]')`);
    for (const [child, parent] of Object.entries(PARENT)) {
      if (parent.table === table) match.push(`NOT EXISTS (SELECT 1 FROM ${child} c WHERE c.${parent.column} = t.id)`);
    }
    if (table === "conversation_chunks") {
      match.push(
        "NOT EXISTS (SELECT 1 FROM conversation_chunks c WHERE c.fts_rowid = t.fts_rowid AND c.rowid <> t.rowid)",
        "(NOT EXISTS (SELECT 1 FROM chunks_fts_v2 WHERE rowid = t.fts_rowid) OR EXISTS (SELECT 1 FROM chunks_fts_v2 WHERE rowid = t.fts_rowid AND org MATCH ?))",
      );
    }
    checks.push(`? = (SELECT COUNT(*) FROM json_each(?) j CROSS JOIN ${table} t ON t.rowid = json_extract(j.value, '$[0]')
                      WHERE t.organization_id = ? AND ${match.join(" AND ")})`);
    args.push(rows.length, JSON.stringify(rows.map((r) => [r.rid, ...fields.map((key) => r[key])])), org);
    if (table === "conversation_chunks") args.push(orgFtsToken(org));
  } else {
    for (const table of MOVED_TABLES) {
      checks.push(`NOT EXISTS (SELECT 1 FROM ${table} WHERE organization_id = ?)`);
      args.push(org);
    }
  }
  const gate = "NOT EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = ?)";
  const seal = () => old.prepare("INSERT OR IGNORE INTO org_move_watch (organization_id, sealed) VALUES (?, 1)").bind(org);
  const statements = [
    seal(), // An aborted target or partially cleared legacy copy may have no watch.
    old.prepare(`DELETE FROM org_move_watch WHERE organization_id = ? AND ${checks.join(" AND ")} RETURNING organization_id`).bind(...args),
    old.prepare(`DELETE FROM org_move_changes WHERE organization_id = ? AND ${gate}`).bind(org, org),
  ];
  if (page) {
    const { table, rows } = page;
    if (table === "conversation_chunks") {
      const fts = rows.map((r) => r.fts_rowid).filter((id) => id !== null);
      statements.push(old.prepare(`DELETE FROM chunks_fts_v2 WHERE rowid IN (SELECT value FROM json_each(?) WHERE ${gate})`)
        .bind(JSON.stringify(fts), org));
    }
    statements.push(old.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?) WHERE ${gate})`)
      .bind(JSON.stringify(rows.map((r) => r.rid)), org), seal());
  }
  if (!page && row.moved_from === "DB") {
    statements.push(old.prepare(`UPDATE org_databases SET moved_from = NULL WHERE ${current} AND ${gate}`).bind(...route, org));
  }
  const result = await old.batch(statements);
  if (result?.length !== statements.length || result.some((r) => !r?.success)) {
    throw new MoveError(`incomplete drop response for ${org}; retry the page`);
  }
  if (result[1].results?.length !== 1) {
    if (page) await explainConflict(old, page.table, page.rows);
    throw new MoveError(`nothing dropped: the route, copy or change log of ${org} changed; check it again`);
  }
  if (!page) {
    const cleared = row.moved_from === "DB" ? result.at(-1) :
      await env.DB.prepare(`UPDATE org_databases SET moved_from = NULL WHERE ${current}`).bind(...route).run();
    if (cleared?.meta.changes !== 1) throw new MoveError(`organization ${org} changed while clearing the old copy`);
  }
}

/** Read just the matching tenant and parent keys, and (for bodies) a prefix for encoding checks. */
async function liveRows(live: D1Database, org: string, table: MovedTable, keys: readonly string[], rows: OldRow[]): Promise<LiveRow[]> {
  const body = BODIES.has(table) ? ", substr(t.content, 1, 8) AS content, t.content_encoding" : "";
  const matches = keys.map((key, i) => `t.${key} IS json_extract(j.value, '$[${i}]')`);
  if (keys.includes("conversation_id")) {
    matches.push("EXISTS (SELECT 1 FROM conversations p WHERE p.id = t.conversation_id AND p.organization_id = t.organization_id)");
  }
  if (table === "message_revisions") {
    matches.push("EXISTS (SELECT 1 FROM messages m WHERE m.id = t.message_id AND m.organization_id = t.organization_id AND m.conversation_id = t.conversation_id)");
  }
  const found = await live.prepare(
    `SELECT t.id${body} FROM json_each(?) j CROSS JOIN ${table} t INDEXED BY sqlite_autoindex_${table}_1
      WHERE t.organization_id = ? AND ${matches.join(" AND ")}`,
  ).bind(JSON.stringify(rows.map((r) => keys.map((key) => r[key]))), org).all<LiveRow>();
  if (!found?.success || !Array.isArray(found.results)) throw new MoveError(`could not read live ${table}`);
  return found.results;
}

/** Only deletes of the actual conversation or message since the switch explain a missing original. */
async function onlyHere(
  env: Env,
  org: string,
  since: string,
  table: MovedTable,
  rows: OldRow[],
  there: LiveRow[],
): Promise<string[]> {
  const found = new Set(there.map((r) => r.id));
  const missing = rows.filter((r) => !found.has(String(r.id)));
  if (missing.length === 0) return [];
  const conversation = (r: OldRow) => String(table === "conversations" ? r.id : r.conversation_id);
  const message = (r: OldRow) => table === "messages" ? r.id : table === "message_revisions" || table === "reindex_kept" ? r.message_id : null;
  const of = [...new Set(missing.flatMap((r) => [conversation(r), message(r)]).filter((v) => v !== null))];
  const logged = await env.DB.prepare(
    `SELECT DISTINCT action, resource_id AS id FROM audit_log INDEXED BY idx_audit_log_action
      WHERE organization_id = ? AND action IN (${LOGGED_DELETES.map(() => "?").join(", ")}) AND created_at >= ?
        AND resource_id IN (SELECT value FROM json_each(?))
        AND (resource_type IS NULL OR resource_type = CASE action WHEN 'message.delete' THEN 'message' ELSE 'conversation' END)`,
  )
    .bind(org, ...LOGGED_DELETES, since, JSON.stringify(of))
    .all<{ action: string; id: string }>();
  const conversations = new Set<string>();
  const messages = new Set<string>();
  for (const log of logged.results) (log.action === "message.delete" ? messages : conversations).add(log.id);
  return missing.filter((r) => {
    const id = message(r);
    return !conversations.has(conversation(r)) && !(typeof id === "string" && messages.has(id));
  }).map((r) => String(r.id));
}

async function misreadThere(env: Env, rows: OldRow[], there: LiveRow[]): Promise<string[]> {
  const was = new Map(rows.map((r) => [r.id, r.content_encoding]));
  // An edit since the move changes the mark too; its body fits.
  const changed = there.filter((r) => r.content_encoding !== was.get(r.id));
  const fits = await mapConcurrent(changed, 6, (r) => bodyFitsItsMark(env, r));
  return changed.filter((_, i) => !fits[i]).map((r) => r.id);
}

/** Report a blocked cascade or shared keyword entry after the transaction refused the page. */
async function explainConflict(old: D1Database, table: MovedTable, rows: OldRow[]): Promise<void> {
  if (table === "conversation_chunks") {
    const duplicate = await old.prepare(
      "SELECT fts_rowid FROM conversation_chunks WHERE fts_rowid IN (SELECT value FROM json_each(?)) GROUP BY fts_rowid HAVING COUNT(*) > 1 LIMIT 1",
    ).bind(JSON.stringify(rows.map((r) => r.fts_rowid))).first<{ fts_rowid: number }>();
    if (duplicate) throw new MoveError(`nothing dropped: keyword entry ${duplicate.fts_rowid} is shared by multiple chunks`);
  }
  for (const [child, parent] of Object.entries(PARENT)) {
    if (parent.table !== table) continue;
    const left = await old
      .prepare(
        `SELECT id, ${parent.column} AS parent, organization_id FROM ${child}
          WHERE ${parent.column} IN (SELECT value FROM json_each(?)) LIMIT 1`,
      )
      .bind(JSON.stringify(rows.map((r) => r.id)))
      .first<{ id: string; parent: string; organization_id: string }>();
    if (left) {
      throw new MoveError(
        `nothing dropped: ${child} ${left.id} of ${left.organization_id} hangs on ${left.parent}, and would be deleted with it`,
      );
    }
  }
}
