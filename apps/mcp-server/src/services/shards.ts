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

/** The main database first, then every bound shard in name order. */
export function allDatabases(env: Env): D1Database[] {
  const bindings = env as unknown as Record<string, unknown>;
  return [env.DB, ...shardBindings(env).map((name) => bindings[name] as D1Database)];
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
