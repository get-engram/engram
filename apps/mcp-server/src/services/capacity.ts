import { PURCHASABLE_PLANS, TIER_LIMITS, type Tier } from "@getengram/shared";
import type { Env } from "../types.js";

// One recurring price per combination keeps the single-subscription invariant.
// A base Pro subscription without extras continues to use its original price.
export function variants() {
  const plans: Record<
    string,
    { cents: number; storage: number; files: number; max: boolean }
  > = {};
  for (const max of [false, true])
    for (const extra of [0, 500000, 1000000])
      for (const files of [0, 25]) {
        if (!max && !extra && !files) continue;
        const key = [max ? "max" : "pro", extra, files].join("_");
        plans[key] = {
          max,
          cents:
            (max ? 2700 : 900) +
            (extra === 500000 ? 700 : extra ? 1200 : 0) +
            (files ? 300 : 0),
          storage: extra + (max ? 2000000 : 0),
          files: (files + (max ? 20 : 0)) * 1024 ** 3,
        };
      }
  return plans;
}
export const plans = variants();
export const packs: Record<string, { messages: number; cents: number }> = {
  import50: { messages: 50000, cents: 1900 },
  import100: { messages: 100000, cents: 3900 },
  import250: { messages: 250000, cents: 8900 },
};
export function variant(tier: string, org: unknown) {
  const key = (org as { capacity_plan?: string } | null)?.capacity_plan;
  return tier === "pro" && key && Object.hasOwn(plans, key)
    ? plans[key]
    : undefined;
}
export async function accountPlan(db: D1Database, id: string, tier: string) {
  if (tier !== "pro") return;
  return variant(
    tier,
    await db
      .prepare("SELECT capacity_plan FROM organizations WHERE id=?")
      .bind(id)
      .first(),
  );
}
export function monthly(tier: Tier, max: boolean, usage: unknown) {
  const base = TIER_LIMITS[tier];
  const credit = PURCHASABLE_PLANS.some((t) => t === tier)
    ? ((usage as { import_credit?: number } | null)?.import_credit ?? 0)
    : 0;
  return {
    ...base,
    messages_per_month: (max ? 300000 : base.messages_per_month) + credit,
    chunks_indexed_per_month:
      (max ? 6000000 : base.chunks_indexed_per_month) + credit * 5,
  };
}
export function prices(
  env: Pick<Env, "CAPACITY_PRICES">,
): Record<string, string> {
  return JSON.parse(env.CAPACITY_PRICES || "{}");
}
export function planForPrice(env: Pick<Env, "CAPACITY_PRICES">, id?: string) {
  if (!id || !env.CAPACITY_PRICES) return;
  const ids = prices(env);
  return Object.keys(plans).find((key) => ids[key] === id);
}
export async function available(env: Env) {
  if (env.CAPACITY_SALES !== "on" || !env.CAPACITY_PRICES) return false;
  const row = await env.DB.prepare(
    `SELECT count(*) n,max(size_bytes) peak FROM
   (SELECT binding,max(size_bytes) size_bytes FROM database_sizes
    WHERE hour>=datetime('now','-90 minutes') GROUP BY binding)`,
  ).first<{ n: number; peak: number }>();
  return !!row && row.n >= 2 && row.peak < 8000000000;
}

// Count actual input characters separately from quota reservations, including
// re-indexing. A failed telemetry write must never cause a duplicate append.
export async function recordEmbedding(
  db: D1Database,
  id: string,
  texts: string[],
) {
  try {
    await db
      .prepare(
        `INSERT INTO usage (id,organization_id,period,embedding_chars,embedding_vectors)
      VALUES ('usg_'||lower(hex(randomblob(16))),?,strftime('%Y-%m','now'),?,?)
      ON CONFLICT(organization_id,period) DO UPDATE SET
      embedding_chars=embedding_chars+excluded.embedding_chars,
      embedding_vectors=embedding_vectors+excluded.embedding_vectors`,
      )
      .bind(
        id,
        texts.reduce((n, t) => n + t.length, 0),
        texts.length,
      )
      .run();
  } catch {
    console.warn("Embedding counters unavailable");
  }
}
