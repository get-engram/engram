import type { Env } from "../types.js";
import { listRows } from "./stripe-list.js";

interface Subscription {
  id: string;
  customer: string;
  status: string;
  cancellation_details?: { reason?: string } | null;
}

interface Account {
  id: string;
  stripe_customer_id: string;
  stripe_subscription_id: string | null;
  tier: string;
}

export function failedPayments(accounts: Account[], subscriptions: Subscription[]) {
  // Stripe lists newest first. An abandoned checkout never replaced a plan.
  const latest = new Map<string, Subscription>();
  for (const sub of subscriptions) {
    if (sub.status.startsWith("incomplete") || latest.has(sub.customer)) continue;
    latest.set(sub.customer, sub);
  }
  const failures: Record<string, "recovery" | "ended"> = {};
  for (const account of accounts) {
    const sub = latest.get(account.stripe_customer_id);
    if (!sub || (account.stripe_subscription_id && account.stripe_subscription_id !== sub.id)) continue;
    if (sub.status === "past_due") failures[account.id] = "recovery";
    else if (account.tier === "free" && (sub.status === "unpaid" ||
      (sub.status === "canceled" && sub.cancellation_details?.reason === "payment_failed"))) {
      failures[account.id] = "ended";
    }
  }
  return failures;
}

export async function loadFailedPayments(env: Env) {
  if (!env.STRIPE_SECRET_KEY) return null;
  try {
    const subscriptions: Subscription[] = [];
    for await (const sub of listRows<Subscription>(env.STRIPE_SECRET_KEY, "/v1/subscriptions", { status: "all" }, 20)) {
      subscriptions.push(sub);
    }
    const { results } = await env.DB.prepare(
      `SELECT id, stripe_customer_id, stripe_subscription_id, tier FROM organizations
       WHERE deleted_at IS NULL AND stripe_customer_id IS NOT NULL
       AND COALESCE(referral_source, '') != 'internal'`,
    ).all<Account>();
    return failedPayments(results, subscriptions);
  } catch {
    return null;
  }
}
