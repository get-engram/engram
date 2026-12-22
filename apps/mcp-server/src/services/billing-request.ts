import { PURCHASABLE_PLANS } from "@getengram/shared";
import type { Env } from "../types.js";

/**
 * What a billing request may ask for, checked before any Stripe call.
 *
 * Shared by POST /api/billing/* (routes/billing.ts) and the
 * manage_subscription tool. Both used to read the request loosely: an unknown
 * plan became Pro, Pro was sold at whatever quantity the caller named, a
 * fractional or string Team quantity went on to Stripe, and success_url,
 * cancel_url and return_url were forwarded wherever they pointed, so a
 * session opened from the account could send its customer to any site
 * afterwards.
 *
 * Every check answers with a verdict, the way services/webhook-url.ts does,
 * and never throws.
 */

/** The website. Always a valid destination: the dashboard names it directly. */
export const SITE_ORIGIN = "https://getengram.app";

/** Longer than any address the website or the worker builds. */
export const BILLING_REDIRECT_MAX_LENGTH = 2048;

/** Stripe Checkout's own ceiling for the seat picker (services/stripe.ts). */
export const MAX_CHECKOUT_QUANTITY = 999;

/**
 * Plans POST /api/billing/checkout sells. Student is asked for by name, but
 * only a live university verification lets it through (routes/billing.ts).
 */
export const CHECKOUT_PLANS = [...PURCHASABLE_PLANS, "student"] as const;
export type CheckoutPlan = (typeof CHECKOUT_PLANS)[number];

export type BillingRedirectField = "success_url" | "cancel_url" | "return_url";

export type BillingRedirectVerdict =
  | { ok: true; url: string }
  | { ok: false; field: BillingRedirectField };

export type CheckoutQuantityVerdict = { ok: true; quantity: number } | { ok: false };

/**
 * A billing request's body. An empty body is {}: nothing requires one. Any
 * other body must be a JSON object; an array, a string, null or text that is
 * not JSON is refused rather than read as {}.
 */
export function parseBillingBody(
  text: string,
): { ok: true; body: Record<string, unknown> } | { ok: false } {
  if (text.trim() === "") return { ok: true, body: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  return { ok: true, body: parsed as Record<string, unknown> };
}

/**
 * The plan a checkout asks for. Absent means Pro, which the CLI and older
 * callers rely on. A name that is not a plan is refused: it used to become
 * Pro, so a typo bought the wrong plan.
 */
export function parseCheckoutPlan(raw: unknown): CheckoutPlan | null {
  if (raw === undefined) return "pro";
  return typeof raw === "string" && (CHECKOUT_PLANS as readonly string[]).includes(raw)
    ? (raw as CheckoutPlan)
    : null;
}

/**
 * The quantity Stripe is asked for.
 *
 * Team is priced per seat: absent means the minimum; otherwise a whole
 * number from 1 to 999, raised to `minSeats` (one seat is Pro with extra
 * steps). Pro and Student are one person's plan and always one seat, whatever
 * was sent: a quantity there used to be charged as extra seats that grant
 * nothing.
 */
export function checkoutQuantity(
  plan: CheckoutPlan,
  raw: unknown,
  minSeats: number,
): CheckoutQuantityVerdict {
  if (plan !== "team") return { ok: true, quantity: 1 };
  if (raw === undefined) return { ok: true, quantity: minSeats };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_CHECKOUT_QUANTITY) {
    return { ok: false };
  }
  return { ok: true, quantity: Math.max(minSeats, raw) };
}

/** Origins a billing redirect may land on: the worker's APP_URL, and the website. */
export function billingRedirectOrigins(env: Pick<Env, "APP_URL">): string[] {
  const origins = new Set<string>();
  try {
    const app = new URL(env.APP_URL);
    if (app.protocol === "https:" || app.protocol === "http:") origins.add(app.origin);
  } catch {
    // An APP_URL that does not parse adds nothing; the website stays allowed.
  }
  origins.add(SITE_ORIGIN);
  return [...origins];
}

/** Whitespace, control characters and the backslash: what a browser reads differently from a parser. */
function hasUnsafeCharacter(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x5c) return true;
  }
  return /\s/.test(raw);
}

/**
 * Where Stripe sends the customer after a checkout or the portal.
 *
 * Absent means `fallback`, the server's own page. Anything else must be a
 * page on one of billingRedirectOrigins: at most 2,048 characters, with no
 * whitespace, control character or backslash, starting with the origin and
 * a slash. A path that begins with a second slash is refused, both as
 * written and as a browser parses it, as the website's safeNext does: once
 * the customer is back, a same-site redirect that repeats the path would
 * otherwise read `//evil.example` as another site.
 *
 * An accepted address is returned exactly as sent, not re-serialized, so a
 * literal {CHECKOUT_SESSION_ID} reaches Stripe for it to fill in, and a
 * fragment such as the dashboard's #import-history survives.
 */
export function validateBillingRedirect(
  field: BillingRedirectField,
  raw: unknown,
  env: Pick<Env, "APP_URL">,
  fallback: string,
): BillingRedirectVerdict {
  if (raw === undefined) return { ok: true, url: fallback };
  if (typeof raw !== "string" || raw.length > BILLING_REDIRECT_MAX_LENGTH || hasUnsafeCharacter(raw)) {
    return { ok: false, field };
  }
  for (const origin of billingRedirectOrigins(env)) {
    if (!raw.startsWith(`${origin}/`) || raw.startsWith(`${origin}//`)) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    // The prefix already fixes the scheme, host and port, so the origin
    // comparison is a second line, not the rule: it keeps a looser prefix
    // check from widening the origins. The path is read as a browser reads it.
    if (parsed.origin !== origin || parsed.pathname.startsWith("//")) continue;
    return { ok: true, url: raw };
  }
  return { ok: false, field };
}

/** The 400 body for a refused redirect. */
export function invalidRedirectBody(
  verdict: { field: BillingRedirectField },
  env: Pick<Env, "APP_URL">,
) {
  return {
    error: "invalid_redirect_url",
    field: verdict.field,
    message: `${verdict.field} must be a page on ${billingRedirectOrigins(env).join(" or ")}.`,
  };
}

export const INVALID_BODY = {
  error: "invalid_body",
  message: "The request body must be a JSON object.",
} as const;

export const INVALID_PLAN = {
  error: "invalid_plan",
  message: `plan must be one of: ${CHECKOUT_PLANS.join(", ")}.`,
} as const;

export const INVALID_QUANTITY = {
  error: "invalid_quantity",
  message: `quantity is the number of Team seats: a whole number from 1 to ${MAX_CHECKOUT_QUANTITY}.`,
} as const;
