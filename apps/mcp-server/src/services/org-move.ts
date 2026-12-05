import { ftsRowid, orgFtsToken } from "@getengram/db";
import { loadChunkTexts } from "./chunk-store.js";
import { databaseNamed } from "./shards.js";
import type { Env } from "../types.js";

/**
 * Moving one organization's data to another database (engram#394 step 4).
 *
 * An operator drives it from the admin routes, one step per call:
 *
 *   start   catalog state 'moving': the organization's reads and writes get
 *           a retryable 503 (OrgMovingError) until the move ends.
 *   copy    page by page, table by table, source rows into the target.
 *           Idempotent: a page copied twice changes nothing.
 *   verify  every table's row count matches, and every chunk in the target
 *           is in its keyword index.
 *   finish  only after a verify that passes: the catalog names the target,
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

/** The move in progress for `org`, or a MoveError saying why there is none. */
export async function currentMove(env: Env, org: string): Promise<Move> {
  const row = await catalog(env, org);
  if (!row || row.state !== "moving" || !row.moving_to) {
    throw new MoveError(`organization ${org} is not being moved`);
  }
  return { org, from: row.binding, to: row.moving_to, source: bound(env, row.binding), target: bound(env, row.moving_to) };
}

/**
 * Pause the organization and record where it is going. Requests already
 * past the catalog check may still be writing: wait a minute before the
 * first copy, and verify (which compares counts) catches any that slipped.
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
  if (row?.state === "moving") {
    if (row.moving_to === to) return { org, from, to, source: bound(env, from), target };
    throw new MoveError(`organization ${org} is already moving to ${row.moving_to}`);
  }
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
  await env.DB.prepare(
    `INSERT INTO org_databases (organization_id, binding, state, moving_to, updated_at)
     VALUES (?, ?, 'moving', ?, datetime('now'))
     ON CONFLICT (organization_id) DO UPDATE SET state = 'moving', moving_to = excluded.moving_to, updated_at = datetime('now')`,
  )
    .bind(org, from, to)
    .run();
  return { org, from, to, source, target };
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
  const page = rows.results ?? [];
  if (page.length === 0) return { table, copied: 0, unindexed: 0, nextAfter: after, done: true };

  let texts: Map<string, string> | null = null;
  if (table === "conversation_chunks") {
    texts = await loadChunkTexts(
      env,
      page.map((r) => ({
        id: String(r.id),
        conversation_id: String(r.conversation_id),
        chunk_text: String(r.chunk_text),
        chunk_encoding: (r.chunk_encoding as string | null) ?? null,
      })),
    );
  }

  const insert = `INSERT OR IGNORE INTO ${table} (${list}) VALUES (${cols.map(() => "?").join(", ")})`;
  let unindexed = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const r of page) {
    const values = cols.map((c) => r[c] ?? null);
    if (texts) {
      const text = texts.get(String(r.id));
      const at = cols.indexOf("fts_rowid");
      if (text === undefined) {
        values[at] = null;
        unindexed++;
        stmts.push(move.target.prepare(insert).bind(...values));
        continue;
      }
      const rid = ftsRowid(String(r.id));
      values[at] = rid;
      stmts.push(
        move.target.prepare(insert).bind(...values),
        // Clear first, so a page copied twice does not index a chunk twice.
        move.target.prepare("DELETE FROM chunks_fts_v2 WHERE rowid = ?").bind(rid),
        move.target
          .prepare("INSERT INTO chunks_fts_v2 (rowid, chunk_text, org) VALUES (?, ?, ?)")
          .bind(rid, text, orgFtsToken(move.org)),
      );
      continue;
    }
    stmts.push(move.target.prepare(insert).bind(...values));
  }
  await move.target.batch(stmts);
  return {
    table,
    copied: page.length,
    unindexed,
    nextAfter: page[page.length - 1]._rid,
    done: page.length < limit,
  };
}

export interface Verification {
  ok: boolean;
  tables: Record<MovedTable, { source: number; target: number }>;
  unindexed: number;
  problems: string[];
}

/** Compare the two copies. `ok` is what finish requires. */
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
  return { ok: problems.length === 0, tables, unindexed, problems };
}

/** Point the catalog at the target, after verifying once more. */
export async function finishMove(env: Env, org: string): Promise<Verification & { home: string }> {
  const move = await currentMove(env, org);
  const v = await verifyMove(move);
  if (!v.ok) throw new MoveError(`not finished, the copies differ: ${v.problems.join("; ")}`);
  const flipped = await env.DB.prepare(
    `UPDATE org_databases SET binding = ?, state = 'live', moving_to = NULL, moved_from = ?, updated_at = datetime('now')
      WHERE organization_id = ? AND state = 'moving' AND moving_to = ?`,
  )
    .bind(move.to, move.from, org, move.to)
    .run();
  if ((flipped.meta.changes ?? 0) !== 1) throw new MoveError(`organization ${org} changed while finishing; nothing flipped`);
  return { ...v, home: move.to };
}

/**
 * Give up a move before finish: drop what reached the target, then let the
 * organization back in where it was. The source was never touched.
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
      WHERE organization_id = ? AND state = 'moving'`,
  )
    .bind(org)
    .run();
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
