import { createTtlMemo } from "../utils/ttl-memo.js";
import { ADMIN_TZ_OFFSET, SLOW_METRICS_ERROR_BACKOFF_MS, SLOW_METRICS_TTL_MS } from "./admin-metrics.js";
import { rowsAcrossOrgs } from "./shards.js";
import type { Env } from "../types.js";

/**
 * Conversations created per day since the first one, for the admin's growth
 * chart. Counts the conversations that exist now (a deleted one is gone from
 * its day), so the running total ends at the same figure as the page's
 * "Conversations" number.
 *
 * One pass per database over idx_conversations_created (organization_id,
 * created_at), which covers the query, so the table itself is not read. An
 * organization is counted where it lives now (orgSlices). The figure moves
 * slowly, so it is cached per isolate like the funnel and the last good
 * answer is served while D1 refuses a recompute.
 */

export interface GrowthPoint {
  /** Day in the admin's timezone (ADMIN_TZ_OFFSET), YYYY-MM-DD. */
  date: string;
  /** Conversations created that day. */
  created: number;
  /** Conversations created up to and including that day. */
  total: number;
}

export interface ConversationGrowth {
  total: number;
  series: GrowthPoint[];
}

const DAY_MS = 86_400_000;
/** The same fixed UTC-6 as ADMIN_TZ_OFFSET, for building the day keys. */
const TZ_SHIFT_MS = 6 * 3_600_000;

const memo = createTtlMemo<ConversationGrowth>({
  ttlMs: SLOW_METRICS_TTL_MS,
  errorBackoffMs: SLOW_METRICS_ERROR_BACKOFF_MS,
  onStale: (err, ageMs) =>
    console.warn(
      `[admin] conversation growth: recompute failed, serving figures from ${Math.round(ageMs / 1000)}s ago — ${
        err instanceof Error ? err.message : String(err)
      }`,
    ),
});

/** Zero-filled days from the first day with a conversation through today, oldest first. */
export function denseGrowth(rows: Array<{ d: string; n: number }>, nowMs: number): ConversationGrowth {
  const byDay = new Map<string, number>();
  for (const r of rows) if (r.d) byDay.set(r.d, (byDay.get(r.d) ?? 0) + r.n);
  if (byDay.size === 0) return { total: 0, series: [] };

  const days = [...byDay.keys()].sort();
  const first = days[0];
  const today = new Date(nowMs - TZ_SHIFT_MS).toISOString().slice(0, 10);
  const last = days[days.length - 1] > today ? days[days.length - 1] : today;

  const series: GrowthPoint[] = [];
  let total = 0;
  for (let t = Date.parse(`${first}T00:00:00Z`); ; t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    const created = byDay.get(date) ?? 0;
    total += created;
    series.push({ date, created, total });
    if (date >= last) break;
  }
  return { total, series };
}

export function loadConversationGrowth(env: Env, nowMs = Date.now()): Promise<ConversationGrowth> {
  return memo.get(async () => {
    const rows = await rowsAcrossOrgs<{ d: string | null; n: number }>(
      env,
      (s) => `SELECT date(created_at, '${ADMIN_TZ_OFFSET}') AS d, COUNT(*) AS n
         FROM conversations
         WHERE created_at IS NOT NULL${s.and("organization_id")}
         GROUP BY d`,
    );
    return denseGrowth(
      rows.filter((r): r is { d: string; n: number } => r.d !== null),
      nowMs,
    );
  });
}

/** Tests only. */
export function resetConversationGrowthCacheForTests(): void {
  memo.reset();
}
