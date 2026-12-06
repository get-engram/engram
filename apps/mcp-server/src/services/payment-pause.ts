import type { Env } from "../types.js";

/**
 * Pausing a paid plan whose renewal failed (engram#831).
 *
 * While Stripe retries a declined renewal the subscription is `past_due`.
 * The org is moved to Free for that time, so paid features stop, and the
 * plan it was on is kept in `payment_paused_tier`. Nothing is deleted. The
 * subscription id and seat count stay, so the moment Stripe reports the
 * subscription active again (a retry succeeds, or the customer pays the
 * invoice) the usual active-subscription update puts the plan back and
 * `clearPaymentPause` forgets the pause. If Stripe gives up instead, the
 * subscription is cancelled and the existing churn path takes over.
 */

interface PauseRow {
  tier: string | null;
  stripe_subscription_id: string | null;
  grace_ends_at: string | null;
  payment_paused_tier: string | null;
  deleted_at: string | null;
}

function isFuture(sqlTime: string | null): boolean {
  if (!sqlTime) return false;
  const t = Date.parse(sqlTime.includes("T") ? sqlTime : sqlTime.replace(" ", "T") + "Z");
  return Number.isFinite(t) && t > Date.now();
}

/**
 * Pause the org's plan for an unpaid renewal of `subscriptionId`. Returns the
 * paused plan (also when it was already paused), or null when nothing was
 * paused: a subscription the org has replaced, an admin grant still in its
 * grace window, a deleted org, or an org with no paid plan to pause.
 */
export async function pauseForPayment(
  db: Env["DB"],
  orgId: string,
  subscriptionId: string | null | undefined,
): Promise<string | null> {
  const org = await db
    .prepare(
      "SELECT tier, stripe_subscription_id, grace_ends_at, payment_paused_tier, deleted_at FROM organizations WHERE id = ?",
    )
    .bind(orgId)
    .first<PauseRow>();
  if (!org || org.deleted_at) return null;
  if (org.stripe_subscription_id && subscriptionId && org.stripe_subscription_id !== subscriptionId) return null;
  if (isFuture(org.grace_ends_at)) return null;
  if (org.payment_paused_tier) return org.payment_paused_tier;
  // Enterprise is negotiated outside Stripe's tiers; Free has nothing to pause.
  if (!org.tier || org.tier === "free" || org.tier === "enterprise") return null;

  // The WHERE re-checks the tier, so two deliveries racing pause once and
  // neither records "free" as the plan to come back to.
  await db
    .prepare(
      `UPDATE organizations
          SET payment_paused_tier = tier, payment_paused_at = datetime('now'), tier = 'free'
        WHERE id = ? AND payment_paused_tier IS NULL AND tier = ?`,
    )
    .bind(orgId, org.tier)
    .run();
  console.log(`[billing] org ${orgId}: ${org.tier} paused, renewal unpaid`);
  return org.tier;
}

/** Forget a pause once the plan is active again (the caller sets the tier). */
export async function clearPaymentPause(db: Env["DB"], orgId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE organizations
          SET payment_paused_tier = NULL, payment_paused_at = NULL, payment_pause_notified_at = NULL
        WHERE id = ? AND payment_paused_tier IS NOT NULL`,
    )
    .bind(orgId)
    .run();
}

/**
 * Claim the one "your plan is paused" email for the org's current pause.
 * True for exactly one caller; false when the org is not paused or the
 * email has already gone (or is going) out.
 */
export async function claimPauseNotice(db: Env["DB"], orgId: string): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE organizations SET payment_pause_notified_at = datetime('now')
        WHERE id = ? AND payment_paused_tier IS NOT NULL AND payment_pause_notified_at IS NULL`,
    )
    .bind(orgId)
    .run();
  return (r.meta?.changes ?? 0) === 1;
}

/** Give a claim back after the email could not be sent, so a later try sends it. */
export async function releasePauseNotice(db: Env["DB"], orgId: string): Promise<void> {
  await db.prepare("UPDATE organizations SET payment_pause_notified_at = NULL WHERE id = ?").bind(orgId).run();
}
