import { onboarding, payoutStatus } from "../services/partner-connect.js";
import { capacityCheckout, applyImport } from "../services/capacity-checkout.js";
import { planForPrice } from "../services/capacity.js";
import { Hono } from "hono";
import { clearPaymentPause, pauseForPayment } from "../services/payment-pause.js";
import { notifyPlanEnded, sendPausedNotice } from "../services/billing-notice.js";
import {
  claimStripeWebhookEvent,
  getOrganizationById,
  getOrganizationByStripeCustomer,
  markStripeWebhookEventProcessed,
  releaseStripeWebhookEvent,
  setOrganizationTier,
} from "@getengram/db";
import {
  TEAM_MIN_SEATS,
  createPortalSession,
  getPrice,
  priceToTier,
  verifyWebhookSignature,

  resolvePlanPrice,
} from "../services/stripe.js";
import { bindStripeCustomer, resolveCachedCustomer } from "../services/stripe-customer.js";
import { checkoutForOrg } from "../services/checkout.js";
import {
  INVALID_BODY,
  INVALID_PLAN,
  INVALID_QUANTITY,
  checkoutQuantity,
  invalidRedirectBody,
  parseBillingBody,
  parseCheckoutPlan,
  validateBillingRedirect,
} from "../services/billing-request.js";
import {
  BLACK_FRIDAY,
  BLACK_FRIDAY_CHECKOUT_NOTE,
  applyOfferPayment,
  blackFridayState,
  offerClosedBody,
  offerSessionExpiry,
} from "../services/black-friday.js";
import { denyUnlessBillingAuthority } from "./guards.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

/**
 * Stamp churned_at when a PAYING org loses its subscription (migration
 * 0030). A paused plan already reads Free. Other Free accounts don't
 * get marked; the flag clears again if they later resubscribe.
 */
async function markChurned(db: Env["DB"], orgId: string): Promise<void> {
  await db
    .prepare(
      "UPDATE organizations SET churned_at = datetime('now'), cancel_at_period_end = 0 WHERE id = ? AND (tier != 'free' OR payment_paused_tier IS NOT NULL)",
    )
    .bind(orgId)
    .run();
}

/**
 * Churn + downgrade an org to free, but ONLY when the terminating Stripe event
 * is about the org's CURRENT subscription. Stripe does not guarantee event
 * ordering: a superseded old sub's late `canceled`/`deleted` can arrive after
 * the new sub's `active` and would otherwise nuke a live payer to "cancelled".
 * Returns false (no-op) when the event is for a stale/foreign subscription.
 */
async function churnIfCurrentSub(
  db: Env["DB"],
  orgId: string,
  eventSubscriptionId: string | null | undefined,
): Promise<boolean> {
  const org = await db
    .prepare("SELECT stripe_subscription_id, grace_ends_at FROM organizations WHERE id = ?")
    .bind(orgId)
    .first<{ stripe_subscription_id: string | null; grace_ends_at: string | null }>();
  const current = org?.stripe_subscription_id;
  if (current && eventSubscriptionId && current !== eventSubscriptionId) {
    // Terminating event is for an old/superseded sub — the org already moved
    // on to a different live subscription. Ignore.
    return false;
  }
  // An admin grant-pro / comp still inside its grace window is operator-managed
  // — a stray Stripe terminal event must not revert it.
  const grace = org?.grace_ends_at;
  if (grace && Date.parse(grace.replace(" ", "T") + "Z") > Date.now()) {
    return false;
  }
  await markChurned(db, orgId);
  // Remove the recovery banner with the subscription. Leaving a pause on a
  // canceled account hides the upgrade button even after Stripe stops retrying.
  await db.prepare(
    `UPDATE organizations SET tier = ?, stripe_subscription_id = ?, seat_limit = ?,
       payment_paused_tier = ?, payment_paused_at = ?, payment_pause_notified_at = ?
     WHERE id = ?`,
  ).bind("free", null, 1, null, null, null, orgId).run();
  return true;
}

import { partnerCode, recordStudentSale } from "../services/student-partners.js";

const billing = new Hono<HonoEnv>();

// One floor for every billing route: the first-party owner, with a key that
// can write (guards.ts). A connected app is refused even holding `write`,
// then a Team member (engram#441), then a read-only key, before any body is
// read or Stripe is asked anything.
//
// Registered FIRST, before /capacity, /checkout and /portal: Hono runs
// middleware and handlers in the order they were added, and a handler that
// answers never reaches a use() added after it.
billing.use("*", async (c, next) => {
  const denied = denyUnlessBillingAuthority(c);
  if (denied) return denied;
  await next();
});

billing.post("/student-partner", async c => {
  const input = await c.req.json<{name?:unknown;channel?:unknown}>().catch(()=>null);
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  const channel = typeof input?.channel === "string" ? input.channel.trim() : "";
  if (!name || name.length>100 || !channel || channel.length>300)
    return c.json({error:"invalid_application"},400);
  await c.env.DB.prepare(`INSERT INTO student_partners(code,owner_id,name,channel)
    VALUES(?,?,?,?) ON CONFLICT(owner_id) DO NOTHING`)
    .bind(crypto.randomUUID().replaceAll("-",""),c.get("auth").organizationId,name,channel).run();
  return c.json({ok:true});
});

billing.get("/student-partner", async c => {
  const partner = await c.env.DB.prepare(`SELECT p.name,p.status,p.connect_account,
    CASE WHEN p.status='approved' THEN p.code END code,
    SUM(CASE WHEN s.status='pending' THEN s.cents ELSE 0 END) pending,
    SUM(CASE WHEN s.status='paid' THEN s.cents ELSE 0 END) paid,
    COUNT(s.session_id) sales
    FROM student_partners p LEFT JOIN student_commissions s ON s.code=p.code
    AND s.status!='rejected' WHERE p.owner_id=? GROUP BY p.code`)
    .bind(c.get("auth").organizationId).first();
  if (!partner) return c.json({partner:null});
  const {connect_account, ...summary} = partner;
  let payout = "disabled";
  if (summary.status === "approved" && c.env.PARTNER_CONNECT_ENABLED === "true") {
    payout = typeof connect_account === "string"
      ? await payoutStatus(c.env,connect_account).catch(() => "unavailable") : "start";
  }
  return c.json({partner:{...summary,payout}});
});

billing.post("/student-partner/onboard", async c => {
  c.header("Cache-Control","no-store");
  const url = await onboarding(c.env,c.get("auth").organizationId).catch(() => null);
  return url ? c.json({url}) : c.json({error:"onboarding_unavailable"},409);
});

/** Team is a shared plan: one seat is Pro with extra steps. */
export { TEAM_MIN_SEATS } from "../services/stripe.js";

/**
 * Does this org currently hold a verified university address?
 *
 * The same proof grants two different things: the Student price for one
 * person, and the Education price on Team seats for a department or lab.
 * Both are revocable the moment the yearly re-verification lapses, which is
 * the only thing keeping either honest.
 */
async function academicallyVerified(db: D1Database, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT student_verified_at, student_expires_at FROM organizations WHERE id = ?`)
    .bind(orgId)
    .first<{ student_verified_at: string | null; student_expires_at: string | null }>();
  return (
    !!row?.student_verified_at &&
    !!row.student_expires_at &&
    new Date(row.student_expires_at + "Z").getTime() > Date.now()
  );
}

billing.post("/capacity",async c=>{
  const body=await c.req.json<{key:string}>().catch(()=>null);
  const url=typeof body?.key==="string" && await capacityCheckout(c.env,c.get("auth").organizationId,body.key);
  return url ? c.json({url}) : c.json({error:"unavailable",message:"This capacity option is unavailable. No charge was made."},409);
});

// POST /api/billing/checkout
// The owner, first-party, with write (the guard above). Creates a Checkout
// Session and returns its URL; the caller redirects the user there.
//
// Body: a JSON object (an empty body counts as {}). Every field is checked
// before Stripe is asked anything (services/billing-request.ts):
//   plan        — "pro" (default), "team" or "student". Any other value is
//                 400 invalid_plan.
//   quantity    — Team seats: a whole number from 1 to 999, raised to the
//                 two-seat minimum; customers can still change it inside
//                 Stripe Checkout, down to that minimum. Otherwise 400
//                 invalid_quantity. Pro and Student are always one seat,
//                 whatever is sent.
//   success_url — where Stripe returns after paying, and
//   cancel_url  — where it returns after backing out. A page on APP_URL's
//                 origin or https://getengram.app, forwarded as sent;
//                 otherwise 400 invalid_redirect_url naming the field.
//   offer       — "black-friday", the 2026 offer, which has ended.
// Other fields are ignored.
billing.post("/checkout", async (c) => {
  const auth = c.get("auth");
  const parsed = parseBillingBody(await c.req.text());
  if (!parsed.ok) return c.json(INVALID_BODY, 400);
  const body = parsed.body;

  const plan = parseCheckoutPlan(body.plan);
  if (!plan) return c.json(INVALID_PLAN, 400);
  const successUrl = validateBillingRedirect(
    "success_url",
    body.success_url,
    c.env,
    `${c.env.APP_URL}/upgrade/success?session_id={CHECKOUT_SESSION_ID}`,
  );
  if (!successUrl.ok) return c.json(invalidRedirectBody(successUrl, c.env), 400);
  const cancelUrl = validateBillingRedirect(
    "cancel_url",
    body.cancel_url,
    c.env,
    `${c.env.APP_URL}/pricing?upgrade=cancelled`,
  );
  if (!cancelUrl.ok) return c.json(invalidRedirectBody(cancelUrl, c.env), 400);

  // Team has a TWO SEAT MINIMUM. A single-seat "team" is Pro with extra
  // steps, and priced per seat it would undercut Pro outright. The floor
  // makes the plan mean what its name says: more than one person sharing a
  // memory. Stripe's seat picker gets the same floor (minQuantity below).
  const seats = checkoutQuantity(plan, body.quantity, TEAM_MIN_SEATS);
  if (!seats.ok) return c.json(INVALID_QUANTITY, 400);

  // Black Friday 2026 (engram#763): one year of Pro for one $27 payment. The
  // price and the deadline are decided here; the request only names the offer.
  if (body.offer !== undefined) {
    if (body.offer !== BLACK_FRIDAY) {
      return c.json({ error: "unknown_offer", message: "That offer does not exist." }, 400);
    }
    const offer = blackFridayState(c.env);
    if (!offer.open) {
      return c.json(offerClosedBody(offer.reason), offer.reason === "offer_ended" ? 410 : 503);
    }
    // A single payment leaves no subscription behind for the guard in
    // checkoutForOrg to find, so an account that already bought the year is
    // stopped here, by its plan, before it can pay $27 twice.
    const current = await c.env.DB.prepare("SELECT tier FROM organizations WHERE id = ?")
      .bind(auth.organizationId)
      .first<{ tier: string }>();
    if (current && current.tier !== "free") {
      return c.json(
        { error: "already_subscribed", message: "This account already has a paid plan." },
        409,
      );
    }
    const outcome = await checkoutForOrg(c.env, auth.organizationId, {
      priceId: offer.priceId,
      successUrl: `${c.env.APP_URL}/upgrade/success?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${c.env.APP_URL}/black-friday?upgrade=cancelled`,
      expiresAt: offerSessionExpiry(),
      allowPromotionCodes: false,
      offer: BLACK_FRIDAY,
      mode: "payment",
      submitMessage: BLACK_FRIDAY_CHECKOUT_NOTE,
    });
    if (outcome.kind === "error") return c.json(outcome.body, outcome.status);
    if (outcome.kind === "already_subscribed") {
      const portal = await createPortalSession(c.env.STRIPE_SECRET_KEY, {
        customerId: outcome.customerId,
        returnUrl: `${c.env.APP_URL}/dashboard`,
      });
      return c.json({ url: portal.url, already_subscribed: true, plan: "pro" });
    }
    return c.json({ url: outcome.url, session_id: outcome.sessionId, plan: "pro", offer: BLACK_FRIDAY });
  }

  // Student pricing is gated server-side (engram#471). A client can ask for
  // it, but only a current verification grants it — never trust the plan field
  // to decide what something costs.
  const academic = await academicallyVerified(c.env.DB, auth.organizationId);
  if (plan === "student" && !academic) {
    return c.json(
      {
        error: "student_not_verified",
        // The dashboard's Student section holds the verification form; the
        // API path this used to name is not a page.
        message: `Student pricing requires a verified university email. Verify yours at ${c.env.APP_URL}/dashboard#student first.`,
      },
      403,
    );
  }

  // Education pricing is APPLIED, never requested: a verified academic org
  // buying Team seats gets the academic price automatically. A client cannot
  // ask for the discount, so asking cannot grant it.
  const { priceId: regularPrice, minSeats } = resolvePlanPrice(c.env, plan, {
    academicallyVerified: academic,
  });
  if ((body.pro_annual === true && body.plan !== "pro") ||
      (body.student_annual === true && plan !== "student")) return c.json(INVALID_PLAN,400);
  const annual = body.student_annual === true || body.pro_annual === true;
  const priceId = annual
    ? (plan === "pro" ? c.env.STRIPE_PRICE_ID_PRO_YEAR : c.env.STRIPE_PRICE_ID_STUDENT_YEAR)
    : regularPrice;
  const code = plan !== "team" && typeof body.partner === "string" && partnerCode.test(body.partner)
    ? body.partner : "";
  if (!priceId) {
    return c.json(
      { error: "price_not_configured", message: `No Stripe price configured for plan="${plan}"` },
      500,
    );
  }

  const campaign = `${plan}-${annual ? "year" : "month"}`;
  if (annual || code) {
    const price = await getPrice(c.env.STRIPE_SECRET_KEY,priceId);
    if (!price.active || price.currency !== "usd" || price.unit_amount !== (plan === "student" ? (annual ? 2700 : 300) : (annual ? 9000 : 900)) ||
        price.recurring?.interval !== (annual ? "year" : "month") || price.recurring.interval_count !== 1) {
      return c.json({error:"price_unavailable",message:"Checkout is unavailable."},503);
    }
  }

  const quantity = seats.quantity;

  // The org's Stripe customer, the one-subscription guard and the session:
  // services/checkout.ts.
  const outcome = await checkoutForOrg(c.env, auth.organizationId, {
    priceId,
    ...(annual || code ? {allowPromotionCodes:false, offer:campaign+":"+code} : {}),
    quantity,
    adjustableQuantity: plan === "team",
    minQuantity: plan === "team" ? minSeats : undefined,
    successUrl: successUrl.url,
    cancelUrl: cancelUrl.url,
  });
  if (outcome.kind === "error") return c.json(outcome.body, outcome.status);
  if (outcome.kind === "already_subscribed") {
    // Already subscribed: the billing portal is where a plan is managed.
    const portal = await createPortalSession(c.env.STRIPE_SECRET_KEY, {
      customerId: outcome.customerId,
      returnUrl: `${c.env.APP_URL}/dashboard`,
    });
    return c.json({ url: portal.url, already_subscribed: true, plan });
  }

  return c.json({ url: outcome.url, session_id: outcome.sessionId, plan, quantity });
});

// POST /api/billing/portal
// Creates a Billing Portal session and returns its URL. The Stripe portal
// exposes the payment method, invoices, and cancel: the owner's, first-party,
// with write (the guard above, engram#441).
//
// Body: a JSON object (an empty body counts as {}). return_url, where the
// portal's back link goes, follows the same rule as checkout's success_url.
billing.post("/portal", async (c) => {
  const auth = c.get("auth");
  const parsed = parseBillingBody(await c.req.text());
  if (!parsed.ok) return c.json(INVALID_BODY, 400);
  const returnUrl = validateBillingRedirect(
    "return_url",
    parsed.body.return_url,
    c.env,
    `${c.env.APP_URL}/dashboard`,
  );
  if (!returnUrl.ok) return c.json(invalidRedirectBody(returnUrl, c.env), 400);

  const org = (await getOrganizationById(c.env.DB, auth.organizationId)) as
    | { id: string; stripe_customer_id: string | null }
    | null;
  // The portal shows the card, the invoices and the cancel button, so only
  // this org's own customer opens it (engram#443): a cached id that turns out
  // to be another org's is unlinked and refused.
  const cached = org ? await resolveCachedCustomer(c.env, org) : null;
  if (!cached?.ok) {
    return c.json(
      {
        error: "no_subscription",
        message: "No Stripe customer is attached to this organization yet.",
      },
      400,
    );
  }

  const session = await createPortalSession(c.env.STRIPE_SECRET_KEY, {
    customerId: cached.customerId,
    returnUrl: returnUrl.url,
  });

  return c.json({ url: session.url });
});

export { billing };

// ---------------------------------------------------------------------------
// Public session verification — lets the success page look up org info from
// a Stripe checkout session_id (unguessable). No API key needed.
// ---------------------------------------------------------------------------

export const billingSession = new Hono<{ Bindings: Env }>();

interface StripeCheckoutSession {
  id: string;
  status: string;
  metadata: Record<string, string>;
  customer_details?: { email?: string };
}

billingSession.post("/", async (c) => {
  const body = await c.req.json<{ session_id?: string }>().catch(() => ({}));
  const sessionId = (body as { session_id?: string }).session_id;
  if (!sessionId || !sessionId.startsWith("cs_")) {
    return c.json({ error: "invalid_session_id" }, 400);
  }

  // Look up the checkout session from Stripe
  const stripeKey = c.env.STRIPE_SECRET_KEY;
  if (!stripeKey) {
    return c.json({ error: "stripe_not_configured" }, 500);
  }

  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${sessionId}`,
    {
      headers: { Authorization: `Bearer ${stripeKey}` },
    },
  );
  if (!res.ok) {
    return c.json({ error: "session_not_found" }, 404);
  }

  const session = (await res.json()) as StripeCheckoutSession;
  if (session.status !== "complete") {
    return c.json({ error: "session_not_complete" }, 400);
  }

  const orgId = session.metadata?.organization_id;
  if (!orgId) {
    return c.json({ error: "no_organization" }, 400);
  }

  const org = (await getOrganizationById(c.env.DB, orgId)) as {
    id: string;
    email: string | null;
    tier: string;
  } | null;
  if (!org) {
    return c.json({ error: "organization_not_found" }, 404);
  }

  return c.json({
    organization_id: org.id,
    email: org.email,
    tier: org.tier,
  });
});

// ---------------------------------------------------------------------------
// Public webhook handler (NOT authed — verified by HMAC signature instead)
// ---------------------------------------------------------------------------

export const billingWebhook = new Hono<{ Bindings: Env }>();

type StripeEvent = {
  created?: number;
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
};

/**
 * A Stripe event id is `evt_` plus an opaque body. The idempotency ledger
 * keys on it, so a signed body that is not shaped like an event is refused
 * before it can touch D1.
 */
const STRIPE_EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;

function asStripeEvent(parsed: unknown): StripeEvent | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const e = parsed as { id?: unknown; created?: unknown; type?: unknown; data?: unknown };
  if (typeof e.id !== "string" || !STRIPE_EVENT_ID.test(e.id)) return null;
  if (typeof e.type !== "string" || e.type.length === 0 || e.type.length > 100) return null;
  if (!e.data || typeof e.data !== "object") return null;
  const obj = (e.data as { object?: unknown }).object;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  return { id: e.id, created: typeof e.created==="number" ? e.created : undefined, type: e.type, data: { object: obj as Record<string, unknown> } };
}

async function resolveOrgIdFromEvent(
  env: Env,
  obj: Record<string, unknown>,
): Promise<string | null> {
  // Prefer explicit metadata set at checkout time
  const meta = (obj.metadata || {}) as Record<string, string>;
  if (meta.organization_id) return meta.organization_id;

  // Fall back to looking up the customer
  const customer = obj.customer as string | undefined;
  if (customer) {
    const org = (await getOrganizationByStripeCustomer(env.DB, customer)) as
      | { id: string }
      | null;
    if (org) return org.id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Billing notices (engram#747): emails about a failed renewal, sent by
// engram-web from hello@getengram.app.
// ---------------------------------------------------------------------------

/**
 * A renewal charge was declined (engram#747). Since engram#831 the plan is
 * paused right away: the org reads Free until the renewal is paid, and the
 * active-subscription update puts it back. Stripe keeps retrying for about
 * two weeks before it cancels. Every failure pauses (idempotently); only a
 * renewal's first failure is announced, and the email links Stripe's own
 * page for paying that invoice.
 */
async function handlePaymentFailed(env: Env, invoice: Record<string, unknown>): Promise<void> {
  if (invoice.billing_reason !== "subscription_cycle") return;

  // The endpoint runs API 2026-04-22.dahlia, which carries the subscription
  // (and the metadata checkout stamped on it) under parent.subscription_details.
  const details = (
    invoice.parent as
      | { subscription_details?: { subscription?: unknown; metadata?: Record<string, unknown> } | null }
      | null
      | undefined
  )?.subscription_details;
  const subscriptionId = typeof details?.subscription === "string" ? details.subscription : null;
  const metaOrgId = details?.metadata?.organization_id;
  const orgId =
    typeof metaOrgId === "string" && metaOrgId ? metaOrgId : await resolveOrgIdFromEvent(env, invoice);
  if (!orgId) return;

  // Null: a replaced subscription, an admin grant, or no paid plan. Nothing
  // of theirs to pause, so nothing to tell them either.
  const pausedTier = await pauseForPayment(env.DB, orgId, subscriptionId);
  if (!pausedTier || invoice.attempt_count !== 1) return;
  await sendPausedNotice(env, orgId, pausedTier, invoice);
}

/**
 * Apply one verified, claimed event to D1. Every D1 write is idempotent (the
 * ledger in front of it makes that a defence in depth rather than the only
 * guard), and an unknown type is a no-op so Stripe stops retrying it. The
 * billing notices lean on the ledger alone: running one again sends the email
 * again, which is what a send that failed wants.
 */
async function applyStripeEvent(env: Env, event: StripeEvent): Promise<void> {
  const obj = event.data.object;

  switch (event.type) {
    case "checkout.session.async_payment_succeeded":
      await recordStudentSale(env.DB,obj);
      break;
    case "charge.refunded":
      await applyImport(env,{...obj,paid_at:event.created},true);
      break;
    case "checkout.session.completed": {
      if(await applyImport(env,{...obj,paid_at:event.created})) break;
      // Cache the customer id on the org (usually already done at /checkout
      // time, but defensive).
      const orgId = await resolveOrgIdFromEvent(env, obj);
      const customer = obj.customer as string | undefined;
      if (orgId && customer) {
        // A refused bind (engram#536) is logged by the binder; the event
        // still completes — a 500 here would only make Stripe retry it.
        await bindStripeCustomer(env.DB, orgId, customer);
      }
      // A plan paid for once (Black Friday 2026, engram#763) has no
      // subscription events: this event is the payment, and grants the year.
      await recordStudentSale(env.DB,obj);
      await applyOfferPayment(env, obj);
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const orgId = await resolveOrgIdFromEvent(env, obj);
      if (!orgId) break;

      const status = obj.status as string;
      const subscriptionId = obj.id as string;
      const items = (obj.items as { data?: Array<{ price?: { id?: string }; quantity?: number }> })
        ?.data;
      const priceId = items?.[0]?.price?.id;
      const quantity = items?.[0]?.quantity ?? 1;

      const newTier = priceToTier(env, priceId);

      if (
        (status === "active" || status === "trialing") &&
        newTier
      ) {
        const seatLimit = newTier === "team" ? quantity : 1;
        await setOrganizationTier(env.DB, orgId, newTier, subscriptionId, seatLimit);
        if(env.CAPACITY_PRICES) await env.DB.prepare("UPDATE organizations SET capacity_plan=? WHERE id=? AND stripe_subscription_id=?")
          .bind(planForPrice(env,priceId)??null,orgId,subscriptionId).run();
        // Track scheduled cancellation ("pro but cancelling" in admin). An
        // active sub also clears any past churn stamp — they came back.
        // Stripe records a scheduled cancel two ways: cancel_at_period_end
        // (bool) or cancel_at (timestamp, e.g. portal "cancel on <date>").
        // Reading only the bool missed real cancellations: the dashboard
        // showed a cancel date while admin showed the plan as healthy.
        const cancelling = Boolean(obj.cancel_at_period_end) || (typeof obj.cancel_at === "number" && obj.cancel_at > 0);
        await env.DB.prepare(
          "UPDATE organizations SET cancel_at_period_end = ?, churned_at = CASE WHEN ? = 0 THEN NULL ELSE churned_at END WHERE id = ?",
        )
          .bind(cancelling ? 1 : 0, cancelling ? 1 : 0, orgId)
          .run();
        // Paid again after a failed renewal (engram#831): the tier is back.
        await clearPaymentPause(env.DB, orgId);
      } else if (status === "past_due") {
        // A renewal failed and Stripe is retrying it. Pause the plan until it
        // is paid (engram#831); the branch above restores it. Usually
        // invoice.payment_failed has already paused it, and this is a no-op.
        await pauseForPayment(env.DB, orgId, subscriptionId);
      } else if (
        status === "canceled" ||
        status === "incomplete_expired" ||
        status === "unpaid"
      ) {
        // Only downgrade if this event is for the org's current sub (guards
        // against out-of-order events from a superseded subscription).
        //
        // `past_due` is not a churn: it pauses the plan (above) and comes
        // back on payment. Stripe escalates to `unpaid` or `canceled` when
        // its retries run out, and those churn here.
        if (await churnIfCurrentSub(env.DB, orgId, subscriptionId)) {
          await notifyPlanEnded(env, orgId, obj);
        }
      }
      break;
    }

    case "customer.subscription.deleted": {
      const orgId = await resolveOrgIdFromEvent(env, obj);
      if (orgId && (await churnIfCurrentSub(env.DB, orgId, obj.id as string))) {
        // Cancelled for non-payment: say so (engram#747).
        await notifyPlanEnded(env, orgId, obj);
      }
      break;
    }

    case "invoice.payment_failed":
      // A declined renewal: pause the plan and tell the customer (engram#747, #831).
      await handlePaymentFailed(env, obj);
      break;

    default:
      // Acknowledge unknown events with 200 so Stripe doesn't keep retrying
      break;
  }
}

billingWebhook.post("/", async (c) => {
  const signature = c.req.header("stripe-signature");
  if (!signature) {
    return c.json({ error: "missing_signature" }, 400);
  }

  // Must use raw body for signature verification
  const rawBody = await c.req.text();

  const valid = await verifyWebhookSignature(
    rawBody,
    signature,
    c.env.STRIPE_WEBHOOK_SECRET,
  );
  if (!valid) {
    return c.json({ error: "invalid_signature" }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const event = asStripeEvent(parsed);
  if (!event) {
    return c.json({ error: "invalid_event" }, 400);
  }

  // Idempotency (engram#454): claim the id before doing anything. A repeat
  // delivery, whether Stripe's own retry or a captured signed body replayed
  // inside the signature window, is acknowledged and otherwise ignored.
  const claimed = await claimStripeWebhookEvent(c.env.DB, event.id, event.type);
  if (!claimed) {
    console.log(`[billing] webhook ${event.type} ${event.id}: already handled, ignored`);
    return c.json({ received: true, duplicate: true });
  }

  try {
    await applyStripeEvent(c.env, event);
  } catch (err) {
    // Give the id back so the retry Stripe sends for the non-2xx runs the
    // handler again instead of being dropped as a duplicate.
    await releaseStripeWebhookEvent(c.env.DB, event.id).catch((releaseErr: unknown) => {
      console.error(
        `[billing] webhook ${event.id}: release failed: ${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)}`,
      );
    });
    throw err;
  }
  await markStripeWebhookEventProcessed(c.env.DB, event.id);

  return c.json({ received: true });
});
