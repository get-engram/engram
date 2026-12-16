/**
 * The databases an organization's data can live in (engram#394).
 *
 * Today that is one: the main database, `DB`. Splitting the largest
 * organizations out adds D1 bindings named `SHARD_<NAME>`; this module is
 * the one place that knows that naming, and the one place that decides
 * which database holds an organization's conversations, messages and
 * search data (the per-organization tables). Accounts, keys, billing,
 * email, audit and the counters on `organizations` always stay in `DB`.
 *
 * Until every query is routed through here, nothing may bind a shard (a
 * test on wrangler.toml holds that line). The sweeps that DELETE stored
 * text when they find no row for it look in every database before calling
 * anything abandoned (allDatabases).
 */
import type { Env } from "../types.js";

/** A binding name that holds a shard. */
export const SHARD_BINDING = /^SHARD_[A-Z0-9_]+$/;

/** Bound shard names, in name order. */
function shardBindings(env: Env): string[] {
  return Object.keys(env as unknown as Record<string, unknown>)
    .filter((name) => SHARD_BINDING.test(name))
    .sort();
}

/** The bindings of every database, the main one ("DB") first. */
export function databaseBindings(env: Env): string[] {
  return ["DB", ...shardBindings(env)];
}

/**
 * The name of the walker object (ChunkMoverDO) for one database. Each keeps
 * its own cursor and nightly starting point, because rowids are per
 * database. The main database's keeps the name it always had, so its state
 * carries over.
 */
export function chunkMoverName(binding: string): string {
  return binding === "DB" ? "chunk-mover" : `chunk-mover:${binding}`;
}

/** The main database first, then every bound shard in name order. */
export function allDatabases(env: Env): D1Database[] {
  const bindings = env as unknown as Record<string, unknown>;
  return [env.DB, ...shardBindings(env).map((name) => bindings[name] as D1Database)];
}

/**
 * allDatabases, for a job that deletes what no database has a row for.
 * Throws OrgDatabaseMissingError when the catalog puts an organization in a
 * database this worker does not bind: that database cannot be asked, so
 * everything the organization stored would look abandoned. This includes
 * a previous home until its rollback copy is explicitly dropped.
 */
export async function everyDatabase(env: Env): Promise<D1Database[]> {
  const rows = await env.DB
    // As in residenceIn, distinguish an empty catalog from a missing answer.
    .prepare(
      `SELECT '' AS organization_id, 'DB' AS binding, NULL AS moving_to, NULL AS moved_from
       UNION ALL SELECT organization_id, binding, moving_to, moved_from FROM org_databases`,
    )
    .all<{ organization_id: string; binding: string; moving_to: string | null; moved_from: string | null }>();
  if (rows?.results?.[0]?.organization_id !== "") throw new Error("reading org_databases returned no rows");
  for (const r of rows.results) {
    for (const name of [r.binding, r.moving_to, r.moved_from]) {
      if (name !== null && !databaseNamed(env, name)) throw new OrgDatabaseMissingError(r.organization_id, name);
    }
  }
  return allDatabases(env);
}

/**
 * Where one organization's data is: `data` for the per-organization tables,
 * `main` for everything else (and the counters kept on `organizations`).
 */
export interface OrgDatabases {
  data: D1Database;
  main: D1Database;
}

/** The organization is being moved between databases; retry shortly. */
export class OrgMovingError extends Error {
  readonly status = 503;
  readonly retryAfterSeconds = 30;
  constructor(readonly organizationId: string) {
    super("This account's memory is being moved. Try again in a minute.");
    this.name = "OrgMovingError";
  }
}

/** The catalog names a database this worker does not bind. Never guess. */
export class OrgDatabaseMissingError extends Error {
  constructor(
    readonly organizationId: string,
    readonly binding: string,
  ) {
    super(`organization ${organizationId} is in ${binding}, which this worker does not bind`);
    this.name = "OrgDatabaseMissingError";
  }
}

/**
 * Resolve an organization's databases. With no shard bound this is `DB`
 * for both and reads nothing. Otherwise it reads org_databases in `DB`: no
 * row means `DB`; a row naming an unbound database throws rather than fall
 * back, since `DB` would answer "empty" for a moved organization; a row in
 * state 'moving' throws OrgMovingError.
 */
export async function orgDatabases(env: Env, organizationId: string): Promise<OrgDatabases> {
  const main = env.DB;
  if (shardBindings(env).length === 0) return { data: main, main };
  const row = await main
    .prepare("SELECT binding, state FROM org_databases WHERE organization_id = ?")
    .bind(organizationId)
    .first<{ binding: string; state: string }>();
  if (row?.state === "moving") throw new OrgMovingError(organizationId);
  if (!row || row.binding === "DB") return { data: main, main };
  const bound = (env as unknown as Record<string, unknown>)[row.binding];
  if (!SHARD_BINDING.test(row.binding) || !bound) {
    throw new OrgDatabaseMissingError(organizationId, row.binding);
  }
  return { data: bound as D1Database, main };
}

/**
 * `[data, organizationId, main]`, the arguments the helpers that also keep
 * a counter on `organizations` take (getOrCreateDefaultConversation).
 */
export async function orgDatabaseArgs(
  env: Env,
  organizationId: string,
): Promise<[D1Database, string, D1Database]> {
  const { data, main } = await orgDatabases(env, organizationId);
  return [data, organizationId, main];
}

/** The database holding an organization's per-organization tables. */
export async function dbFor(env: Env, organizationId: string): Promise<D1Database> {
  return (await orgDatabases(env, organizationId)).data;
}

/**
 * One database's share of the per-organization tables, for a read across
 * every organization (engram#394 step 2).
 *
 * A moved organization's old rows stay in its former database for a while
 * after the move, so "every row in every database" would count it twice.
 * Each slice therefore narrows its database to the organizations whose
 * catalog home it is: `and(col)` / `where(col)` give the SQL to append and
 * `binds` the values it needs, after every other value of the statement.
 *
 * With no shard bound there is one slice, `DB`, and both return "": the
 * statement is exactly what it was before sharding, plans included.
 */
export interface OrgSlice {
  binding: string;
  db: D1Database;
  /** " AND <filter>", or "" when the slice needs none. */
  and(column: string): string;
  /** " WHERE <filter>", or "" when the slice needs none. */
  where(column: string): string;
  binds: unknown[];
}

function slice(binding: string, db: D1Database, filter: ((column: string) => string) | null, binds: unknown[]): OrgSlice {
  return {
    binding,
    db,
    and: (column) => (filter ? ` AND ${filter(column)}` : ""),
    where: (column) => (filter ? ` WHERE ${filter(column)}` : ""),
    binds,
  };
}

/**
 * The slices to read for a cross-organization figure: `DB` (less the
 * organizations homed elsewhere), then each shard that is home to at least
 * one organization. Throws OrgDatabaseMissingError when the catalog homes
 * an organization in a database this worker does not bind, rather than
 * leave it out of the figure.
 */
export async function orgSlices(env: Env): Promise<OrgSlice[]> {
  const shards = shardBindings(env);
  if (shards.length === 0) return [slice("DB", env.DB, null, [])];
  const homed = await env.DB
    .prepare("SELECT organization_id, binding FROM org_databases WHERE binding != 'DB'")
    .all<{ organization_id: string; binding: string }>();
  const byBinding = new Map<string, string[]>();
  for (const r of homed.results ?? []) {
    if (!shards.includes(r.binding)) throw new OrgDatabaseMissingError(r.organization_id, r.binding);
    byBinding.set(r.binding, [...(byBinding.get(r.binding) ?? []), r.organization_id]);
  }
  const bindings = env as unknown as Record<string, D1Database>;
  return [
    // The catalog lives in DB, so DB can leave the others out itself.
    slice(
      "DB",
      env.DB,
      byBinding.size === 0
        ? null
        : (column) => `${column} NOT IN (SELECT organization_id FROM org_databases WHERE binding != 'DB')`,
      [],
    ),
    ...[...byBinding].map(([binding, orgs]) =>
      slice(binding, bindings[binding], (column) => `${column} IN (SELECT value FROM json_each(?))`, [
        JSON.stringify(orgs),
      ]),
    ),
  ];
}

/** Add up one number across every slice. `sql(s)` must name it `n`. */
export async function sumAcrossOrgs(
  env: Env,
  sql: (s: OrgSlice) => string,
  binds: unknown[] = [],
): Promise<number> {
  let total = 0;
  for (const s of await orgSlices(env)) {
    const row = await s.db.prepare(sql(s)).bind(...binds, ...s.binds).first<{ n: number | null }>();
    total += row?.n ?? 0;
  }
  return total;
}

/**
 * Rows keyed by organization, gathered from every slice. An organization
 * has one home, so no key comes from two slices.
 */
export async function rowsAcrossOrgs<T>(
  env: Env,
  sql: (s: OrgSlice) => string,
  binds: unknown[] = [],
): Promise<T[]> {
  const out: T[] = [];
  for (const s of await orgSlices(env)) {
    const res = await s.db.prepare(sql(s)).bind(...binds, ...s.binds).all<T>();
    out.push(...(res.results ?? []));
  }
  return out;
}

/**
 * Whose rows a database holds. "here": the organization reads and writes
 * them. "moving": a move is still copying them in, or the organization is
 * paused while the last changes are copied out. "left": a finished move
 * left them behind, and they wait to be dropped.
 */
export type Residence = "here" | "moving" | "left";

/**
 * Tells, for rows found in `binding`, whether their organization's data is
 * in that database. A walk over one database's rows has to ask: an
 * organization that deletes a conversation removes it from its own database
 * and its text from R2, and neither an old copy nor a half-made one hears
 * of it (a move in progress catches up later). A paused organization's rows
 * are left alone too: whatever a walk changed in them would have to be
 * caught up before the move could finish.
 */
export async function residenceIn(env: Env, binding: string): Promise<(organizationId: string) => Residence> {
  if (shardBindings(env).length === 0) return () => "here";
  // Read as "nobody has moved", an empty answer would let a walk write an
  // old copy's text over what the organization has now. So the first row is
  // always there, and an answer without it is no answer.
  const rows = await env.DB
    .prepare(
      `SELECT '' AS organization_id, 'DB' AS binding, 'live' AS state, NULL AS moving_to
       UNION ALL SELECT organization_id, binding, state, moving_to FROM org_databases`,
    )
    .all<{ organization_id: string; binding: string; state: string; moving_to: string | null }>();
  if (!rows?.results?.length) throw new Error("reading org_databases returned no rows");
  const catalog = new Map(rows.results.map((r) => [r.organization_id, r]));
  return (organizationId) => {
    const row = catalog.get(organizationId);
    // No row means the main database (orgDatabases).
    if ((row?.binding ?? "DB") === binding) return row?.state === "moving" ? "moving" : "here";
    return row?.moving_to === binding ? "moving" : "left";
  };
}

/** The database a binding name refers to, for the operator's one-database tools. */
export function databaseNamed(env: Env, binding: string | undefined): D1Database | null {
  if (!binding || binding === "DB") return env.DB;
  if (!SHARD_BINDING.test(binding)) return null;
  return ((env as unknown as Record<string, D1Database | undefined>)[binding]) ?? null;
}

/**
 * Conversation and message counts per organization in the shards, for the
 * account lists that join organizations to conversations in the main
 * database (engram#394). Empty while no shard is home to an organization.
 */
export async function shardConversationCounts(
  slices: OrgSlice[],
): Promise<Map<string, { conversations: number; total_messages: number }>> {
  const counts = new Map<string, { conversations: number; total_messages: number }>();
  for (const s of slices) {
    if (s.binding === "DB") continue;
    const res = await s.db
      .prepare(
        `SELECT organization_id, COUNT(*) AS conversations, COALESCE(SUM(message_count), 0) AS total_messages
         FROM conversations${s.where("organization_id")}
         GROUP BY organization_id`,
      )
      .bind(...s.binds)
      .all<{ organization_id: string; conversations: number; total_messages: number }>();
    for (const r of res.results ?? []) {
      counts.set(r.organization_id, { conversations: r.conversations, total_messages: r.total_messages });
    }
  }
  return counts;
}

/**
 * Add the shards' counts to account rows read from the main database and,
 * when the list is sorted by one of those counts, sort and cut the page
 * here (the database could only sort by its own part).
 */
export function withShardCounts<
  T extends { id: string; created_at: string; conversations: number; total_messages: number },
>(
  rows: T[],
  counts: Map<string, { conversations: number; total_messages: number }>,
  cut?: { key: "conversations" | "total_messages"; ascending: boolean; offset: number; limit: number },
): T[] {
  let out = rows.map((r) => {
    const more = counts.get(r.id);
    return more
      ? { ...r, conversations: r.conversations + more.conversations, total_messages: r.total_messages + more.total_messages }
      : r;
  });
  if (cut) {
    const sign = cut.ascending ? 1 : -1;
    out = out
      .sort((a, b) => sign * (a[cut.key] - b[cut.key]) || (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .slice(cut.offset, cut.offset + cut.limit);
  }
  return out;
}
