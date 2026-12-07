import { ftsRowid, orgFtsToken } from "@getengram/db";
import { loadChunkTexts } from "./chunk-store.js";
import { databaseNamed } from "./shards.js";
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
 *           and every chunk in the target is in its keyword index.
 *   finish  only once paused, after a verify that passes: the catalog names the target,
 *           state 'live', and moved_from the source. The source rows stay
 *           for a week, unread (the catalog points away from them), as the
 *           way back.
 *   abort   before finish: drops what was copied and returns to 'live' in
 *           the source, as if nothing happened.
 *   drop    a week after finish: deletes the old copy, a page at a time.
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

/** The parent each child row needs in the target first (foreign keys). */
const PARENT: Partial<Record<MovedTable, { column: string; table: MovedTable }>> = {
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
  };
}

/** The move in progress for `org`, or a MoveError saying why there is none. */
export async function currentMove(env: Env, org: string): Promise<Move> {
  const row = await catalog(env, org);
  if (!row?.moving_to) throw new MoveError(`organization ${org} is not being moved`);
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
  return { org, from, to, source, target, paused: false };
}

/**
 * Take the organization offline for the end of the move: its reads and
 * writes get a retryable 503 until finish or abort. Requests already past
 * the catalog check may still be writing; their changes are recorded like
 * any other, so wait a minute, then catch up until nothing is left.
 */
export async function pauseMove(env: Env, org: string): Promise<Move> {
  const move = await currentMove(env, org);
  if (move.paused) return move;
  const r = await env.DB.prepare(
    `UPDATE org_databases SET state = 'moving', updated_at = datetime('now')
      WHERE organization_id = ? AND state = 'live' AND moving_to = ?`,
  )
    .bind(org, move.to)
    .run();
  if ((r.meta.changes ?? 0) !== 1) throw new MoveError(`organization ${org} changed while pausing; try again`);
  return { ...move, paused: true };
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
 * `after`) into the target. INSERT OR IGNORE, so a page copied twice, or a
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
  const fetched = rows.results ?? [];
  if (fetched.length === 0) return { table, copied: 0, waiting: 0, unindexed: 0, nextAfter: after, done: true };
  const page = await withParents(move.target, table, fetched);

  const { stmts, unindexed } = await rowWrites(env, move, table, cols, page, "ignore");
  if (stmts.length > 0) await move.target.batch(stmts);
  return {
    table,
    copied: page.length,
    waiting: fetched.length - page.length,
    unindexed,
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

/** The rows whose parent the target already holds (or that need none). */
async function withParents<R extends Record<string, unknown>>(
  target: D1Database,
  table: MovedTable,
  rows: R[],
  arriving: Set<string> = new Set(),
): Promise<R[]> {
  const parent = PARENT[table];
  if (!parent) return rows;
  const wanted = [...new Set(rows.map((r) => String(r[parent.column])))].filter((id) => !arriving.has(id));
  const present = new Set(arriving);
  for (const ids of lists(wanted)) {
    const found = await target
      .prepare(`SELECT id FROM ${parent.table} WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .all<{ id: string }>();
    for (const r of found.results ?? []) present.add(r.id);
  }
  return rows.filter((r) => present.has(String(r[parent.column])));
}

/**
 * The statements that write `rows` of `table` into the target: INSERT OR
 * IGNORE for the bulk copy, an upsert by id for catchup. A chunk is indexed
 * for keyword search in the same batch as its row, cleared first so a chunk
 * written twice is indexed once; one whose text cannot be read gets
 * fts_rowid NULL and counts as unindexed.
 */
async function rowWrites(
  env: Env,
  move: Move,
  table: MovedTable,
  cols: string[],
  rows: Record<string, unknown>[],
  how: "ignore" | "upsert",
): Promise<{ stmts: D1PreparedStatement[]; unindexed: number }> {
  let texts: Map<string, string> | null = null;
  if (table === "conversation_chunks" && rows.length > 0) {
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
  const sql =
    how === "ignore"
      ? `INSERT OR IGNORE INTO ${table} ${values}`
      : `INSERT INTO ${table} ${values} ON CONFLICT (id) DO UPDATE SET ${cols
          .filter((c) => c !== "id")
          .map((c) => `${c} = excluded.${c}`)
          .join(", ")}`;
  let unindexed = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const bound = cols.map((c) => r[c] ?? null);
    if (!texts) {
      stmts.push(move.target.prepare(sql).bind(...bound));
      continue;
    }
    const rid = ftsRowid(String(r.id));
    const text = texts.get(String(r.id));
    bound[cols.indexOf("fts_rowid")] = text === undefined ? null : rid;
    stmts.push(
      move.target.prepare(sql).bind(...bound),
      move.target.prepare("DELETE FROM chunks_fts_v2 WHERE rowid = ?").bind(rid),
    );
    if (text === undefined) {
      unindexed++;
      continue;
    }
    stmts.push(
      move.target
        .prepare("INSERT INTO chunks_fts_v2 (rowid, chunk_text, org) VALUES (?, ?, ?)")
        .bind(rid, text, orgFtsToken(move.org)),
    );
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
 * Replay up to `limit` recorded changes, oldest first: each named row is
 * read from the source as it is now, and written to the target, or deleted
 * from it if the source no longer has it. A conversation's tags are
 * replaced whole. Deletes go first, children before parents, then writes,
 * parents before children. The changes replayed are then forgotten; any
 * recorded while this ran come later and are replayed by the next call.
 */
export async function catchUp(env: Env, move: Move, limit = CATCH_UP_PAGE): Promise<CatchUp> {
  const log =
    (
      await move.source
        .prepare("SELECT seq, table_name, row_key FROM org_move_changes WHERE organization_id = ? ORDER BY seq LIMIT ?")
        .bind(move.org, Math.min(limit, CATCH_UP_PAGE))
        .all<{ seq: number; table_name: string; row_key: string }>()
    ).results ?? [];
  if (log.length === 0) return { replayed: 0, written: 0, deleted: 0, waiting: 0, unindexed: 0, left: 0, done: true };

  const keys = new Map<MovedTable, string[]>();
  for (const e of log) {
    const table = e.table_name as MovedTable;
    if (!MOVED_TABLES.includes(table)) continue;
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
    const rows =
      (
        await move.source
          .prepare(`SELECT ${cols.join(", ")} FROM ${table} WHERE organization_id = ? AND ${keyCol} IN (${marks})`)
          .bind(move.org, ...ids)
          .all<Record<string, unknown>>()
      ).results ?? [];
    now.set(table, rows);
    // Tags: drop the conversation's tags and write them again below.
    const gone = table === "conversation_tags" ? ids : ids.filter((id) => !rows.some((r) => r.id === id));
    if (gone.length === 0) continue;
    const gmarks = gone.map(() => "?").join(", ");
    if (table === "conversation_chunks") {
      deletes.push(
        move.target
          .prepare(
            `DELETE FROM chunks_fts_v2 WHERE rowid IN
               (SELECT fts_rowid FROM conversation_chunks WHERE organization_id = ? AND id IN (${gmarks}) AND fts_rowid IS NOT NULL)`,
          )
          .bind(move.org, ...gone),
      );
    }
    deletes.push(
      move.target.prepare(`DELETE FROM ${table} WHERE organization_id = ? AND ${keyCol} IN (${gmarks})`).bind(move.org, ...gone),
    );
    if (table !== "conversation_tags") deleted += gone.length;
  }

  const writes: D1PreparedStatement[] = [];
  let written = 0;
  let waiting = 0;
  let unindexed = 0;
  const arriving = new Map<MovedTable, Set<string>>();
  for (const table of MOVED_TABLES) {
    const rows = now.get(table);
    if (!rows || rows.length === 0) continue;
    const parent = PARENT[table];
    const ready = await withParents(move.target, table, rows, parent ? arriving.get(parent.table) : undefined);
    waiting += rows.length - ready.length;
    arriving.set(table, new Set(ready.map((r) => String(r.id))));
    const cols = await columns(move.target, table);
    const w = await rowWrites(env, move, table, cols, ready, table === "conversation_tags" ? "ignore" : "upsert");
    writes.push(...w.stmts);
    written += ready.length;
    unindexed += w.unindexed;
  }
  const stmts = [...deletes, ...writes];
  if (stmts.length > 0) await move.target.batch(stmts);

  // A row still waiting for its parent keeps its change, so a later call
  // writes it once the parent is there.
  const keep = new Set<string>();
  if (waiting > 0) {
    for (const [table, rows] of now) {
      const done = arriving.get(table) ?? new Set();
      for (const r of rows) {
        const key = String(table === "conversation_tags" ? r.conversation_id : r.id);
        if (table !== "conversation_tags" && !done.has(key)) keep.add(`${table}\u0000${key}`);
      }
    }
  }
  const forget = log.filter((e) => !keep.has(`${e.table_name}\u0000${e.row_key}`)).map((e) => e.seq);
  for (const seqs of lists(forget)) {
    await move.source
      .prepare(`DELETE FROM org_move_changes WHERE seq IN (${seqs.map(() => "?").join(", ")})`)
      .bind(...seqs)
      .run();
  }
  const left = await pendingChanges(move);
  return { replayed: forget.length, written, deleted, waiting, unindexed, left, done: left === 0 };
}

async function pendingChanges(move: Move): Promise<number> {
  return (
    (
      await move.source
        .prepare("SELECT COUNT(*) AS n FROM org_move_changes WHERE organization_id = ?")
        .bind(move.org)
        .first<{ n: number }>()
    )?.n ?? 0
  );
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
  const count = async (db: D1Database, table: MovedTable) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ?`).bind(move.org).first<{ n: number }>())
      ?.n ?? 0;
  const tables = {} as Verification["tables"];
  const problems: string[] = [];
  for (const table of MOVED_TABLES) {
    const [source, target] = [await count(move.source, table), await count(move.target, table)];
    tables[table] = { source, target };
    if (source !== target) problems.push(`${table}: ${source} in ${move.from}, ${target} in ${move.to}`);
  }
  const unindexed =
    (
      await move.target
        .prepare("SELECT COUNT(*) AS n FROM conversation_chunks WHERE organization_id = ? AND fts_rowid IS NULL")
        .bind(move.org)
        .first<{ n: number }>()
    )?.n ?? 0;
  if (unindexed > 0) problems.push(`${unindexed} chunk(s) in ${move.to} are not in the keyword index`);
  const pending = await pendingChanges(move);
  if (pending > 0) problems.push(`${pending} change(s) in ${move.from} are not caught up yet`);
  return { ok: problems.length === 0, tables, unindexed, pending, problems };
}

/** Point the catalog at the target, after verifying once more. */
export async function finishMove(env: Env, org: string): Promise<Verification & { home: string }> {
  const move = await currentMove(env, org);
  if (!move.paused) throw new MoveError(`organization ${org} is still online; pause it and catch up first`);
  const v = await verifyMove(move);
  if (!v.ok) throw new MoveError(`not finished, the copies differ: ${v.problems.join("; ")}`);
  const flipped = await env.DB.prepare(
    `UPDATE org_databases SET binding = ?, state = 'live', moving_to = NULL, moved_from = ?, updated_at = datetime('now')
      WHERE organization_id = ? AND state = 'moving' AND moving_to = ?`,
  )
    .bind(move.to, move.from, org, move.to)
    .run();
  if ((flipped.meta.changes ?? 0) !== 1) throw new MoveError(`organization ${org} changed while finishing; nothing flipped`);
  await stopWatching(move.source, org);
  return { ...v, home: move.to };
}

/**
 * Give up a move before finish: drop what reached the target, then let the
 * organization back in where it was (if it was paused) and stop recording
 * its changes. The source rows were never touched.
 */
export async function abortMove(env: Env, org: string): Promise<{ home: string; dropped: number }> {
  const move = await currentMove(env, org);
  // Keyword index entries first, while the chunks still say which they are.
  await move.target
    .prepare(
      `DELETE FROM chunks_fts_v2 WHERE rowid IN
         (SELECT fts_rowid FROM conversation_chunks WHERE organization_id = ? AND fts_rowid IS NOT NULL)`,
    )
    .bind(org)
    .run();
  let dropped = 0;
  // Children first; the conversations' cascade would get most of them, but
  // a row copied without its parent would not be reached by it.
  for (const table of [...MOVED_TABLES].reverse()) {
    const r = await move.target.prepare(`DELETE FROM ${table} WHERE organization_id = ?`).bind(org).run();
    dropped += r.meta.changes ?? 0;
  }
  await env.DB.prepare(
    `UPDATE org_databases SET state = 'live', moving_to = NULL, updated_at = datetime('now')
      WHERE organization_id = ? AND moving_to = ?`,
  )
    .bind(org, move.to)
    .run();
  await stopWatching(move.source, org);
  return { home: move.from, dropped };
}

/** How long the old copy stays after a move, as the way back. */
export const KEEP_OLD_COPY_DAYS = 7;
export const DROP_PAGE = 200;

export interface DropPage {
  from: string;
  deleted: number;
  done: boolean;
}

/**
 * Delete one page of the copy a finished move left behind, children before
 * parents, keyword index entries with their chunks. Refuses before the
 * week is up, while a move is under way, or when the copy is where the
 * catalog now reads from. Once nothing is left, moved_from is cleared.
 * Call until done.
 */
export async function dropOldCopy(
  env: Env,
  org: string,
  now: Date = new Date(),
  limit = DROP_PAGE,
): Promise<DropPage> {
  const row = await catalog(env, org);
  if (!row?.moved_from) throw new MoveError(`organization ${org} has no old copy to drop`);
  if (row.state !== "live") throw new MoveError(`organization ${org} is being moved`);
  if (row.moved_from === row.binding) {
    throw new MoveError(`the old copy is in ${row.binding}, where ${org} is read from; nothing dropped`);
  }
  const finished = Date.parse(`${row.updated_at.replace(" ", "T")}Z`);
  const keepUntil = finished + KEEP_OLD_COPY_DAYS * 86_400_000;
  if (!(now.getTime() >= keepUntil)) {
    throw new MoveError(`the old copy stays until ${new Date(keepUntil).toISOString()}`);
  }
  return dropPage(env, org, row.moved_from, limit);
}

/**
 * For the account purge (cron/purge-deleted.ts): the copy a finished move
 * left behind is the deleted organization's data too, so it goes without
 * waiting out the week. Deletes up to `pages` pages; true once none is
 * left (or there never was one). The live copy is the purge's own job.
 */
export async function eraseOldCopy(env: Env, org: string, pages: number, limit = DROP_PAGE): Promise<boolean> {
  const row = await catalog(env, org);
  if (!row?.moved_from) return true;
  if (row.moved_from === row.binding) {
    // Never the copy being read; just forget the pointer.
    await env.DB.prepare("UPDATE org_databases SET moved_from = NULL WHERE organization_id = ?").bind(org).run();
    return true;
  }
  for (let i = 0; i < pages; i++) {
    if ((await dropPage(env, org, row.moved_from, limit)).done) return true;
  }
  return false;
}

async function dropPage(env: Env, org: string, from: string, limit: number): Promise<DropPage> {
  const old = bound(env, from);
  for (const table of [...MOVED_TABLES].reverse()) {
    const page = `SELECT rowid FROM ${table} WHERE organization_id = ? LIMIT ?`;
    const stmts: D1PreparedStatement[] = [];
    if (table === "conversation_chunks") {
      stmts.push(
        old
          .prepare(
            `DELETE FROM chunks_fts_v2 WHERE rowid IN
               (SELECT fts_rowid FROM conversation_chunks WHERE rowid IN (${page}) AND fts_rowid IS NOT NULL)`,
          )
          .bind(org, limit),
      );
    }
    stmts.push(old.prepare(`DELETE FROM ${table} WHERE rowid IN (${page})`).bind(org, limit));
    const results = await old.batch(stmts);
    const n = results[results.length - 1].meta.changes ?? 0;
    // One table's page per call keeps each call small on a busy database.
    if (n > 0) return { from, deleted: n, done: false };
  }
  await env.DB.prepare("UPDATE org_databases SET moved_from = NULL WHERE organization_id = ? AND moved_from = ?")
    .bind(org, from)
    .run();
  return { from, deleted: 0, done: true };
}
