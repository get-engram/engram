/**
 * The databases an organization's data can live in (engram#394).
 *
 * Today that is one: the main database, `DB`. Splitting the largest
 * organizations out adds D1 bindings named `SHARD_<NAME>`; this module is
 * the one place that knows that naming.
 *
 * Until every query is routed to an organization's own database, nothing
 * may bind a shard (a test on wrangler.toml holds that line). What this
 * guards ahead of that are the sweeps that DELETE stored text when they
 * find no row for it: a row that lives in a shard is not missing, so they
 * look in every database before calling anything abandoned.
 */
import type { Env } from "../types.js";

/** A binding name that holds a shard. */
export const SHARD_BINDING = /^SHARD_[A-Z0-9_]+$/;

/** The main database first, then every bound shard in name order. */
export function allDatabases(env: Env): D1Database[] {
  const bindings = env as unknown as Record<string, unknown>;
  const shards = Object.keys(bindings)
    .filter((name) => SHARD_BINDING.test(name))
    .sort()
    .map((name) => bindings[name] as D1Database);
  return [env.DB, ...shards];
}
