import type { Env } from "../types.js";
import { databaseBindings, OrgMovingError } from "./shards.js";

/** A failed release needs attention. It must never turn a completed append
 * into a failed request the client would repeat, or obscure a write error. */
async function releaseWriters(env: Env, orgs: string[], token: string): Promise<void> {
  try {
    if (orgs.length === 1) {
      await env.DB.prepare("DELETE FROM org_move_writers WHERE organization_id = ? AND token = ?")
        .bind(orgs[0], token).run();
    } else {
      await env.DB.prepare(
        "DELETE FROM org_move_writers WHERE organization_id IN (SELECT value FROM json_each(?)) AND token = ?",
      ).bind(JSON.stringify(orgs), token).run();
    }
  } catch (err) {
    console.error(`[org-move] failed to release writer ticket ${token} for ${orgs.length} account(s). Check before moving.`, err);
  }
}

/**
 * Protect an operation that spans D1 and shared R2 or Vectorize objects.
 * Acquire before choosing a database. The insert and pause's conditional
 * update both run on the catalog primary. If we win, pause must retry. If
 * pause won, the request retries without having touched any object.
 *
 * Never time out a writer while it could still be running. An abandoned
 * ticket blocks a future move, not ordinary traffic. Check the operation
 * before clearing such a ticket.
 */
export async function withOrgWriter<T>(env: Env, org: string, run: () => Promise<T>): Promise<T> {
  if (databaseBindings(env).length === 1) return run();
  const token = crypto.randomUUID();
  const { meta } = await env.DB.prepare(
    `INSERT INTO org_move_writers (organization_id, token)
     SELECT ?, ? WHERE NOT EXISTS (
       SELECT 1 FROM org_databases WHERE organization_id = ? AND state <> 'live'
     )`,
  ).bind(org, token, org).run();
  if (meta.changes !== 1) throw new OrgMovingError(org);
  try {
    return await run();
  } finally {
    await releaseWriters(env, [org], token);
  }
}

export function trackOrgWriter<Args extends unknown[], T>(
  write: (env: Env, org: string, ...args: Args) => Promise<T>,
) {
  return (env: Env, org: string, ...args: Args) => withOrgWriter(env, org, () => write(env, org, ...args));
}

/**
 * A copy or repair job already read its page on a specific database. Admit
 * writes only if each account is still live there. A changed home rejects
 * the whole page before any object write, so a retry re-reads the page.
 * Use the catalog environment, even when the page came from a shard.
 */
export async function withPageWriters<T>(
  env: Env,
  binding: string,
  rows: ReadonlyArray<{ organization_id: string }>,
  run: () => Promise<T>,
): Promise<T> {
  if (rows.length === 0 || databaseBindings(env).length === 1) return run();
  const orgs = [...new Set(rows.map((r) => r.organization_id))];
  const token = crypto.randomUUID();
  try {
    const result = await env.DB.prepare(
      `INSERT INTO org_move_writers (organization_id, token)
       SELECT requested.value, ? FROM json_each(?) requested
       JOIN organizations o ON o.id = requested.value
       LEFT JOIN org_databases home ON home.organization_id = requested.value
       WHERE coalesce(home.binding, 'DB') = ? AND coalesce(home.state, 'live') = 'live'
       RETURNING organization_id`,
    ).bind(token, JSON.stringify(orgs), binding).all<{ organization_id: string }>();
    const admitted = new Set(result.results.map((r) => r.organization_id));
    for (const org of orgs) if (!admitted.has(org)) throw new OrgMovingError(org);
    return await run();
  } finally {
    await releaseWriters(env, orgs, token);
  }
}
