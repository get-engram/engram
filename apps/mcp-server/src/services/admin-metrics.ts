import { createTtlMemo } from "../utils/ttl-memo.js";
import { RECALL_EVIDENCE, SEARCH_EVIDENCE } from "./activation-milestones.js";
import { annualPlansStatement, type AnnualPlanRow } from "./annual-plans.js";
import type { OrgSlice } from "./shards.js";

/**
 * The queries behind GET /admin/metrics, split by cost (engram#551).
 *
 * Measured on production D1 (2026-11-05): the activation funnel was ~2 s
 * (13 s on a bad run) and ~5.5M rows read per run, the chunk count reads
 * another ~1M rows, and the other seven statements together take ~50 ms and
 * ~50k rows. The admin page polls the endpoint every 30 s. Firing all of
 * that as eight parallel statements is what pushed D1 into "requests queued
 * for too long", which the worker reports as 503 and which blanked the
 * admin page (engram-web#274).
 *
 * So: the cheap group goes to D1 as ONE batch (one request, one queue
 * slot), and the expensive group is cached per isolate for ten minutes and
 * served stale when D1 refuses the recompute. The funnel counts are
 * lifetime cohorts that move by single digits a day; the chunk count is a
 * capacity figure. Neither needs to be live.
 *
 * The cache alone was not enough (engram#553): D1 runs one statement at a
 * time per database, so every cold isolate's first funnel run still held
 * the whole database for seconds and the users pages queued behind it into
 * a 503. The funnel is now one scan of organizations with index probes —
 * ~14k rows and well under a second on production for the same six
 * numbers — so a cold isolate costs nothing anyone can notice.
 */

/**
 * The admin dashboard reports days in the operator's timezone, not UTC.
 *
 * Timestamps are stored in UTC; SQLite's bare `date('now')` is also UTC, so
 * "today" used to roll over at 18:00 local. Between 6pm and midnight the
 * board showed "0 signups today" while people were signing up during the
 * operator's actual day.
 *
 * Mexico abolished DST in October 2022, so America/Mexico_City is a fixed
 * UTC-6 year-round and a constant offset is exact — no tz database needed
 * (D1/SQLite has no timezone support beyond fixed modifiers anyway). If the
 * operator ever moves to a zone that observes DST, this must become a real
 * timezone conversion rather than a fixed offset.
 */
export const ADMIN_TZ_OFFSET = "-6 hours";

/** How long the funnel and chunk count are served before being recomputed. */
export const SLOW_METRICS_TTL_MS = 10 * 60_000;
/** After a failed recompute, how long the stale figures are served before trying D1 again. */
export const SLOW_METRICS_ERROR_BACKOFF_MS = 60_000;

export interface AdminActivation {
  connected: number;
  first_memory_saved: number;
  first_search: number;
  first_successful_recall: number;
  second_session: number;
  returned_after_7_days: number;
}

export interface TodaySignup {
  id: string;
  name: string;
  email: string | null;
  tier: string;
  referral_source: string | null;
  created_at: string;
}

export interface FastMetrics {
  signups: { total: number; last_1d: number; last_7d: number; last_30d: number };
  active_users_30d: number;
  tiers: Record<string, number>;
  referrals: Record<string, number>;
  conversations: number;
  messages: number;
  api_keys: number;
  today_signups: TodaySignup[];
  /**
   * Running prepaid plans, a row per purchase (engram#768). Rows rather
   * than a count: the route adds them up against Stripe's subscribers, so
   * an account holding both is counted once.
   */
  annual_plans: AnnualPlanRow[];
}

export interface SlowMetrics {
  activation: AdminActivation;
  chunks: number;
  /** When these figures were computed (ISO 8601). */
  computed_at: string;
}

function rows<T>(result: D1Result<unknown> | undefined): T[] {
  return (result?.results ?? []) as T[];
}

function row<T>(result: D1Result<unknown> | undefined): T | undefined {
  return rows<T>(result)[0];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The per-organization figures in the shards (engram#394): one batch per
 * shard, plus one probe of organizations for the active count, whose
 * deleted_at is in the main database. Nothing at all while no shard holds
 * an organization.
 */
async function shardFastFigures(
  db: D1Database,
  slices: OrgSlice[],
): Promise<{ active: number; conversations: number; messages: number }> {
  const out = { active: 0, conversations: 0, messages: 0 };
  for (const s of slices) {
    if (s.db === db) continue;
    const [active, totals] = await s.db.batch([
      s.db
        .prepare(
          `SELECT DISTINCT organization_id AS id FROM conversations
           WHERE updated_at >= datetime('now', '-30 days') AND message_count > 0${s.and("organization_id")}`,
        )
        .bind(...s.binds),
      s.db
        .prepare(
          `SELECT COUNT(*) as conversations, COALESCE(SUM(message_count), 0) as messages
           FROM conversations${s.where("organization_id")}`,
        )
        .bind(...s.binds),
    ]);
    const ids = rows<{ id: string }>(active).map((r) => r.id);
    if (ids.length > 0) {
      const live = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM organizations WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL",
        )
        .bind(JSON.stringify(ids))
        .first<{ n: number }>();
      out.active += live?.n ?? 0;
    }
    const sums = row<{ conversations: number; messages: number }>(totals);
    out.conversations += sums?.conversations ?? 0;
    out.messages += sums?.messages ?? 0;
  }
  return out;
}

/**
 * The cheap figures, as one D1 batch. Always live. `slices` (orgSlices)
 * narrow the main database to the organizations it holds and add the
 * shards'; without them the main database is taken to hold every one.
 */
export async function loadFastMetrics(db: D1Database, slices: OrgSlice[] = []): Promise<FastMetrics> {
  const own = slices.find((s) => s.db === db);
  const and = (column: string) => own?.and(column) ?? "";
  const where = (column: string) => own?.where(column) ?? "";
  const [orgs, active, tiers, totals, keys, referrals, today, annual] = await db.batch([
    db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN created_at >= datetime('now', '-1 days') THEN 1 ELSE 0 END) as last_1d,
        SUM(CASE WHEN created_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) as last_7d,
        SUM(CASE WHEN created_at >= datetime('now', '-30 days') THEN 1 ELSE 0 END) as last_30d
      FROM organizations WHERE deleted_at IS NULL
    `),

    db.prepare(`
      SELECT COUNT(DISTINCT o.id) as active
      FROM organizations o
      JOIN conversations c ON c.organization_id = o.id
      WHERE c.updated_at >= datetime('now', '-30 days')
        AND c.message_count > 0
        AND o.deleted_at IS NULL${and("c.organization_id")}
    `),

    db.prepare(`
      SELECT COALESCE(tier, 'free') as tier, COUNT(*) as count
      FROM organizations WHERE deleted_at IS NULL
      GROUP BY tier
    `),

    db.prepare(`
      SELECT
        COUNT(*) as conversations,
        COALESCE(SUM(message_count), 0) as messages
      FROM conversations${where("organization_id")}
    `),

    db.prepare(`SELECT COUNT(*) as api_keys FROM api_keys`),

    db.prepare(`
      SELECT COALESCE(referral_source, 'unknown') as source, COUNT(*) as count
      FROM organizations WHERE deleted_at IS NULL
      GROUP BY referral_source
      ORDER BY count DESC
    `),

    db.prepare(`
      SELECT id, name, email, tier, referral_source, created_at
      FROM organizations
      WHERE date(created_at, '${ADMIN_TZ_OFFSET}') = date('now', '${ADMIN_TZ_OFFSET}')
        AND deleted_at IS NULL
      ORDER BY created_at DESC
    `),

    annualPlansStatement(db),
  ]);

  const o = row<{ total: number; last_1d: number; last_7d: number; last_30d: number }>(orgs);

  const tierMap: Record<string, number> = {};
  for (const r of rows<{ tier: string; count: number }>(tiers)) tierMap[r.tier] = r.count;

  const referralMap: Record<string, number> = {};
  for (const r of rows<{ source: string; count: number }>(referrals)) referralMap[r.source] = r.count;

  const t = row<{ conversations: number; messages: number }>(totals);
  const shards = await shardFastFigures(db, slices);

  return {
    signups: {
      total: o?.total ?? 0,
      last_1d: o?.last_1d ?? 0,
      last_7d: o?.last_7d ?? 0,
      last_30d: o?.last_30d ?? 0,
    },
    active_users_30d: (row<{ active: number }>(active)?.active ?? 0) + shards.active,
    tiers: tierMap,
    referrals: referralMap,
    conversations: (t?.conversations ?? 0) + shards.conversations,
    messages: (t?.messages ?? 0) + shards.messages,
    api_keys: row<{ api_keys: number }>(keys)?.api_keys ?? 0,
    today_signups: rows<TodaySignup>(today),
    annual_plans: rows<AnnualPlanRow>(annual),
  };
}

const slowMemo = createTtlMemo<SlowMetrics>({
  ttlMs: SLOW_METRICS_TTL_MS,
  errorBackoffMs: SLOW_METRICS_ERROR_BACKOFF_MS,
  onStale: (err, ageMs) =>
    console.warn(
      `[admin] metrics: funnel recompute failed, serving figures from ${Math.round(ageMs / 1000)}s ago — ${errorMessage(err)}`,
    ),
});

/**
 * The expensive figures, from the per-isolate cache. Computed at most once
 * per SLOW_METRICS_TTL_MS; the last good figures are served while D1 is
 * refusing the recompute. A cold isolate with a failing D1 throws, exactly
 * as the uncached code did.
 */
export function loadSlowMetrics(db: D1Database, slices: OrgSlice[] = []): Promise<SlowMetrics> {
  const own = slices.find((s) => s.db === db);
  return slowMemo.get(async () => {
    const [funnel, chunks] = await db.batch([
      // Activation funnel (engram#onboarding) — replaces the misleading
      // "active in the last 30 days" framing (which was ~true for any org
      // that merely signed up recently) with events that actually predict
      // whether someone experienced the product: saved something beyond
      // the auto-seeded welcome note, searched, got a real recall back,
      // and came back later.
      //
      // Shape matters here (engram#553): ONE scan of organizations (~2.6k
      // rows) with correlated probes that idx_audit_log_action and
      // idx_audit_log_org_created answer in O(1) per org. The previous form
      // joined audit_log (~900k rows) to organizations four times and
      // aggregated the whole table each time — 5.5M rows and 2–13 s per run
      // on production, during which D1 answered nothing else. Same six
      // numbers (verified side by side on production), 14k rows, <0.5 s.
      // Keep every subquery correlated on o.id; the cache test pins the shape.
      //
      // audit_log keeps 90 days (engram#555), so each milestone is its stamp
      // on organizations (which outlives the rows, see activation-milestones)
      // OR the live probe (anything since the last nightly stamp). The stamp
      // comes first so a stamped org never runs the probe.
      db.prepare(`
        SELECT
          COUNT(*) AS connected,
          SUM(CASE WHEN o.messages_stored_total > 1 THEN 1 ELSE 0 END) AS first_memory_saved,
          SUM(CASE WHEN o.first_search_at IS NOT NULL OR EXISTS (
            SELECT 1 FROM audit_log a
             WHERE a.organization_id = o.id AND ${SEARCH_EVIDENCE}
          ) THEN 1 ELSE 0 END) AS first_search,
          SUM(CASE WHEN o.first_recall_at IS NOT NULL OR EXISTS (
            SELECT 1 FROM audit_log a
             WHERE a.organization_id = o.id AND ${RECALL_EVIDENCE}
          ) THEN 1 ELSE 0 END) AS first_successful_recall,
          -- "active on at least two distinct days" without counting days:
          -- the first activity (stamped, else the earliest row) and the
          -- latest row fall on different dates.
          SUM(CASE WHEN o.second_session_at IS NOT NULL
                     OR date(COALESCE(o.first_activity_at,
                                      (SELECT MIN(a.created_at) FROM audit_log a WHERE a.organization_id = o.id)))
                        != date((SELECT MAX(a.created_at) FROM audit_log a WHERE a.organization_id = o.id))
              THEN 1 ELSE 0 END) AS second_session,
          SUM(CASE WHEN o.returned_7d_at IS NOT NULL OR EXISTS (
            SELECT 1 FROM audit_log a
             WHERE a.organization_id = o.id
               AND a.created_at >= datetime(o.created_at, '+7 days')
          ) THEN 1 ELSE 0 END) AS returned_after_7_days
        FROM organizations o
        WHERE o.deleted_at IS NULL AND COALESCE(o.referral_source,'') != 'internal'
      `),
      db.prepare(`SELECT COUNT(*) as chunks FROM conversation_chunks${own?.where("organization_id") ?? ""}`),
    ]);
    let shardChunks = 0;
    for (const s of slices) {
      if (s.db === db) continue;
      const r = await s.db
        .prepare(`SELECT COUNT(*) as chunks FROM conversation_chunks${s.where("organization_id")}`)
        .bind(...s.binds)
        .first<{ chunks: number }>();
      shardChunks += r?.chunks ?? 0;
    }

    const f = row<AdminActivation>(funnel);
    return {
      activation: {
        connected: f?.connected ?? 0,
        first_memory_saved: f?.first_memory_saved ?? 0,
        first_search: f?.first_search ?? 0,
        first_successful_recall: f?.first_successful_recall ?? 0,
        second_session: f?.second_session ?? 0,
        returned_after_7_days: f?.returned_after_7_days ?? 0,
      },
      chunks: (row<{ chunks: number }>(chunks)?.chunks ?? 0) + shardChunks,
      computed_at: new Date().toISOString(),
    };
  });
}

/** Tests share one isolate; let each start cold. */
export function resetAdminMetricsCacheForTests(): void {
  slowMemo.reset();
}
