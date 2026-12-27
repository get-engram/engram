import type { Env } from "../types.js";
import { TIER_LIMITS } from "@getengram/shared";
import { priceToTier } from "./stripe.js";
import { claimStripeWebhookEvent, markStripeWebhookEventProcessed, releaseStripeWebhookEvent, getOrganizationById } from "@getengram/db";
import { websiteBearer } from "./secrets.js";
import { claimPauseNotice, releasePauseNotice } from "./payment-pause.js";

// ---------------------------------------------------------------------------
// Billing notices (engram#747): emails about a failed renewal, sent by
// engram-web from hello@getengram.app.
// ---------------------------------------------------------------------------

type BillingNotice = "payment-failed" | "plan-ended";

/**
 * Hand a billing notice to engram-web. One that could not be handed over
 * throws: the webhook then gives its claim back and answers 500, so Stripe's
 * redelivery sends it again instead of the customer never hearing. Both
 * callers are safe to run twice.
 */
export async function sendBillingNotice(
  env: Env,
  notice: BillingNotice,
  body: { to: string; org_id: string } & Record<string, unknown>,
): Promise<boolean> {
  const bearer = websiteBearer(env);
  if (!env.APP_URL || !bearer) {
    console.error(`[billing] ${notice} email for org ${body.org_id}: no APP_URL or website bearer, not sent`);
    return false;
  }
  const res = await fetch(`${env.APP_URL}/api/email/${notice}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`[billing] ${notice} email for org ${body.org_id}: website answered ${res.status}`);
  }
  return true;
}

/**
 * Tell the org its plan is paused until the renewal is paid (engram#831),
 * first on failure and once more after 48 hours. The webhook sends it on a renewal's first failure, and the
 * Stripe reconcile sends it for a pause the webhook never announced. An email
 * that could not be handed over gives its claim back and throws, so the
 * webhook's redelivery or the next reconcile sends it.
 */
export async function sendPausedNotice(
  env: Env,
  orgId: string,
  pausedTier: string,
  invoice: Record<string, unknown>,
): Promise<boolean> {
  const org = (await getOrganizationById(env.DB, orgId)) as { email: string | null; deleted_at: string | null } | null;
  if (!org || org.deleted_at) return false;
  const to = org.email ?? (typeof invoice.customer_email === "string" ? invoice.customer_email : null);
  if (!to) return false;
  const first = await claimPauseNotice(env.DB, orgId);
  if (!first) {
    // One follow-up per open renewal, even when multiple syncs overlap.
    if (typeof invoice.id !== "string" || !invoice.hosted_invoice_url || invoice.status !== "open") return false;
    const due = await env.DB.prepare(
      `SELECT id FROM organizations WHERE id = ? AND tier = 'free'
       AND payment_paused_tier = ? AND payment_pause_notified_at
       BETWEEN datetime('now', '-7 days') AND datetime('now', '-48 hours')`,
    ).bind(orgId, pausedTier).first();
    if (!due) return false;
  }

  const next = invoice.next_payment_attempt;
  try {
    const body = {
      to,
      tier: pausedTier,
      paused: true,
      amount_due: invoice.amount_remaining ?? invoice.amount_due,
      currency: invoice.currency,
      next_payment_attempt: typeof next === "number" && next > 0 ? new Date(next * 1000).toISOString() : null,
      hosted_invoice_url: invoice.hosted_invoice_url,
      org_id: orgId,
    };
    if (!first) return deliverOnce(env, "payment-failed", String(invoice.id), body);
    if (!(await sendBillingNotice(env, "payment-failed", body))) {
      await releasePauseNotice(env.DB, orgId);
      return false;
    }
  } catch (err) {
    if (first) await releasePauseNotice(env.DB, orgId);
    throw err;
  }
  return true;
}

// A subscription can end via update, deletion or reconciliation. Share the
// Stripe ledger across those paths with a key distinct from Stripe event IDs.
async function deliverOnce(env: Env, notice: BillingNotice, id: string, body: Parameters<typeof sendBillingNotice>[2]) {
  const key = `notice:${notice}:${id}`;
  if (!(await claimStripeWebhookEvent(env.DB, key, `notice.${notice}`))) return false;
  try {
    if (!(await sendBillingNotice(env, notice, body))) {
      await releaseStripeWebhookEvent(env.DB, key);
      return false;
    }
  } catch (error) {
    await releaseStripeWebhookEvent(env.DB, key);
    throw error;
  }
  await markStripeWebhookEventProcessed(env.DB, key);
  return true;
}

type NoticeOrg = {
  email: string | null;
  tier: string | null;
  deleted_at: string | null;
  stripe_subscription_id: string | null;
  messages_stored_total: number | null;
};

export async function notifyPlanEnded(env: Env, orgId: string, subscription: {
  id?: unknown;
  status?: unknown;
  cancellation_details?: unknown;
  items?: unknown;
}): Promise<void> {
  const reason = (subscription.cancellation_details as { reason?: unknown } | null | undefined)?.reason;
  if (typeof subscription.id !== "string") return;
  if (subscription.status !== "unpaid" && !(subscription.status === "canceled" && reason === "payment_failed")) return;

  const org = (await getOrganizationById(env.DB, orgId)) as NoticeOrg | null;
  if (!org || org.deleted_at || !org.email || org.tier !== "free" || org.stripe_subscription_id) return;

  const items = (subscription.items as { data?: Array<{ price?: { id?: string } }> } | undefined)?.data;
  await deliverOnce(env, "plan-ended", subscription.id, {
    to: org.email,
    tier: priceToTier(env, items?.[0]?.price?.id),
    stored_messages: typeof org.messages_stored_total === "number" ? org.messages_stored_total : null,
    free_limit: TIER_LIMITS.free.storage_messages,
    org_id: orgId,
  });
}
