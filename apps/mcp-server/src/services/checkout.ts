import { getOrganizationById } from "@getengram/db";
import { createCheckoutSession, createOrGetCustomer, stripeFetch } from "./stripe.js";
import { bindStripeCustomer, resolveCachedCustomer } from "./stripe-customer.js";
import type { Env } from "../types.js";

/** What starting a checkout for an org came to. */
export type CheckoutOutcome =
  | { kind: "error"; status: 400 | 404 | 409 | 503; body: { error: string; message?: string } }
  /** The customer already holds a live subscription; no session was created. */
  | { kind: "already_subscribed"; customerId: string }
  | { kind: "session"; url: string; sessionId: string };

/**
 * Start a Stripe Checkout for an org: its Stripe customer, the
 * one-subscription guard, then the session. HTTP checkouts and the
 * manage_subscription tool must both check the customer's ownership
 * (#443, #536) and any existing subscription (#834).
 *
 * The caller decides who may ask and at what price; nothing here trusts a
 * request body.
 */
export async function checkoutForOrg(
  env: Env,
  organizationId: string,
  params: {
    priceId: string;
    quantity?: number;
    adjustableQuantity?: boolean;
    minQuantity?: number;
    successUrl: string;
    cancelUrl: string;
    expiresAt?: number;
    allowPromotionCodes?: boolean;
    offer?: string;
    mode?: "subscription" | "payment";
    submitMessage?: string;
  },
): Promise<CheckoutOutcome> {
  const org = (await getOrganizationById(env.DB, organizationId)) as
    | { id: string; email: string | null; stripe_customer_id: string | null }
    | null;
  if (!org) return { kind: "error", status: 404, body: { error: "organization_not_found" } };
  if (!org.email) {
    return {
      kind: "error",
      status: 400,
      body: {
        error: "missing_email",
        message: "Organization has no email on file. Contact support to attach one.",
      },
    };
  }

  // Ensure a Stripe customer exists and is cached on the org row. The cached
  // one must be this org's own (engram#443): a foreign or vanished customer is
  // unlinked and replaced, never checked out against.
  const cached = await resolveCachedCustomer(env, org);
  let customerId: string | null = cached.ok ? cached.customerId : null;
  if (!customerId) {
    const customer = await createOrGetCustomer(env.STRIPE_SECRET_KEY, org.email, org.id);
    customerId = customer.id;
    // Refused when another org already holds this customer (engram#536):
    // never create a checkout session against a customer that is not
    // provably this org's alone.
    if ((await bindStripeCustomer(env.DB, org.id, customerId)) === "conflict") {
      return {
        kind: "error",
        status: 409,
        body: {
          error: "stripe_customer_conflict",
          message: "This billing identity is already attached to another organization. Contact support.",
        },
      };
    }
  }

  // A paused plan can appear Free while Stripe still has a subscription
  // (#834). Only a confirmed empty result for every status permits checkout.
  try {
    for (const status of ["active", "trialing", "past_due", "unpaid"]) {
      const subs = await stripeFetch<{ data: unknown[] }>(
        env.STRIPE_SECRET_KEY,
        `/subscriptions?customer=${encodeURIComponent(customerId)}&status=${status}&limit=1`,
      );
      if (!Array.isArray(subs.data)) throw new Error("Invalid Stripe subscription list");
      if (subs.data.length > 0) return { kind: "already_subscribed", customerId };
    }
  } catch {
    return {
      kind: "error",
      status: 503,
      body: {
        error: "subscription_check_failed",
        message: "We couldn't verify your current subscription. Please try again in a moment.",
      },
    };
  }

  const session = await createCheckoutSession(env.STRIPE_SECRET_KEY, {
    customerId,
    priceId: params.priceId,
    quantity: params.quantity,
    adjustableQuantity: params.adjustableQuantity,
    minQuantity: params.minQuantity,
    successUrl: params.successUrl,
    cancelUrl: params.cancelUrl,
    organizationId: org.id,
    expiresAt: params.expiresAt,
    allowPromotionCodes: params.allowPromotionCodes,
    offer: params.offer,
    mode: params.mode,
    submitMessage: params.submitMessage,
  });
  return { kind: "session", url: session.url, sessionId: session.id };
}
