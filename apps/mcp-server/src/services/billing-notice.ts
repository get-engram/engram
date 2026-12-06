import type { Env } from "../types.js";
import { getOrganizationById } from "@getengram/db";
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
): Promise<void> {
  const bearer = websiteBearer(env);
  if (!env.APP_URL || !bearer) {
    console.error(`[billing] ${notice} email for org ${body.org_id}: no APP_URL or website bearer, not sent`);
    return;
  }
  const res = await fetch(`${env.APP_URL}/api/email/${notice}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`[billing] ${notice} email for org ${body.org_id}: website answered ${res.status}`);
  }
}

/**
 * Tell the org its plan is paused until the renewal is paid (engram#831),
 * once per pause: the webhook sends it on a renewal's first failure, and the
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
  if (!(await claimPauseNotice(env.DB, orgId))) return false;

  const next = invoice.next_payment_attempt;
  try {
    await sendBillingNotice(env, "payment-failed", {
      to,
      tier: pausedTier,
      paused: true,
      amount_due: invoice.amount_due,
      currency: invoice.currency,
      next_payment_attempt: typeof next === "number" && next > 0 ? new Date(next * 1000).toISOString() : null,
      hosted_invoice_url: invoice.hosted_invoice_url,
      org_id: orgId,
    });
  } catch (err) {
    await releasePauseNotice(env.DB, orgId);
    throw err;
  }
  return true;
}
