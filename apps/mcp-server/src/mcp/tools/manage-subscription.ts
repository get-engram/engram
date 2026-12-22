import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getOrganizationById } from "@getengram/db";
import { TIER_LIMITS, PURCHASABLE_PLANS } from "@getengram/shared";
import { createPortalSession, resolvePlanPrice } from "../../services/stripe.js";
import { checkoutForOrg } from "../../services/checkout.js";
import { resolveCachedCustomer } from "../../services/stripe-customer.js";
import { audit } from "../../services/audit.js";
import {
  INVALID_QUANTITY,
  MAX_CHECKOUT_QUANTITY,
  checkoutQuantity,
} from "../../services/billing-request.js";
import { BILLING_CONNECTOR_REFUSAL, BILLING_MEMBER_REFUSAL } from "../../routes/guards.js";
import { isExternalOAuthClient, isSeatMember } from "../auth-kind.js";
import { hasScope, scopeError } from "../scopes.js";
import type { Env, AuthContext } from "../../types.js";

/** A refusal, as the tool's error result. */
function forbidden(message: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: "forbidden", message }) }],
    isError: true as const,
  };
}

/** "pro" → "Pro", for the paused-plan sentence. */
const planName = (tier: string) => tier.charAt(0).toUpperCase() + tier.slice(1);

/** Active academic verification — grants the Education price on Team seats. */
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

export function registerManageSubscription(
  server: McpServer,
  env: Env,
  auth: AuthContext,
) {
  server.tool(
    "manage_subscription",
    "View the current subscription or get a link to upgrade or manage the plan. Returns a Stripe Checkout URL for upgrades or a billing portal URL for existing subscribers.",
    {
      action: z
        .enum(["status", "upgrade", "portal"])
        .default("status")
        .describe(
          '"status" — show current tier and limits. "upgrade" — get a checkout link to subscribe to Pro or Team. "portal" — get a link to manage an existing subscription.',
        ),
      plan: z
        .enum(PURCHASABLE_PLANS)
        .optional()
        .describe('Target plan for upgrade. Defaults to "pro". Only used with action "upgrade".'),
      quantity: z
        .number()
        .int()
        .min(1)
        .max(MAX_CHECKOUT_QUANTITY)
        .optional()
        .describe(
          `Number of Team seats, a whole number from 1 to ${MAX_CHECKOUT_QUANTITY}; Team's two-seat minimum raises 1 to 2. Only used with action "upgrade" and plan "team". Pro is one seat, so the value is ignored there.`,
        ),
    },
    {
      title: "Manage subscription",
      readOnlyHint: false,
      destructiveHint: false,
      // Repeating an upgrade/downgrade request mints a fresh Stripe checkout
      // or portal session each time — not idempotent.
      idempotentHint: false,
      openWorldHint: true,
    },
    async (params) => {
      // Billing changes are the owner's alone (engram#441), made first-party
      // with a key that can write: the floor POST /api/billing/* applies
      // (routes/guards.ts denyUnlessBillingAuthority). "status" stays open —
      // seeing the plan's limits is not a billing act — but the portal
      // (payment method, invoices, cancel) and checkout are.
      if (params.action !== "status") {
        // server.ts never registers this tool for a connected app; refused
        // here too, so that is not the only thing keeping one out.
        if (isExternalOAuthClient(auth)) return forbidden(BILLING_CONNECTOR_REFUSAL);
        if (isSeatMember(auth)) return forbidden(BILLING_MEMBER_REFUSAL);
        if (!hasScope(auth, "write")) return scopeError("write");
      }

      if (params.action !== "upgrade") {
        const org = (await getOrganizationById(env.DB, auth.organizationId)) as {
          id: string;
          stripe_customer_id: string | null;
          payment_paused_tier: string | null;
        } | null;

        if (!org) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: "Organization not found" }) }],
            isError: true,
          };
        }

        // --- STATUS ---
        if (params.action === "status") {
          const limits = TIER_LIMITS[auth.tier];
          // A plan whose renewal failed reads Free until it is paid
          // (engram#831), but the subscription is still there: checkout would
          // only lead back to the portal, so this is not an upgrade.
          const paused = org.payment_paused_tier ?? null;
          await audit(env.DB, auth.organizationId, auth.apiKeyId, "subscription.status", "organization", auth.organizationId);
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                tier: auth.tier,
                messages_per_month: limits.messages_per_month,
                seats: limits.seats,
                webhooks: limits.webhooks,
                upgrade_available: !paused && (auth.tier === "free" || auth.tier === "pro"),
                payment_paused_tier: paused,
                ...(paused
                  ? {
                      message: `The ${planName(paused)} plan is paused until its renewal is paid. Action "portal" opens the billing portal, where the card can be updated.`,
                    }
                  : {}),
              }),
            }],
          };
        }

        // --- PORTAL ---
        // Only this org's own customer opens the portal (engram#443); a cached
        // id that is another org's, or gone, is unlinked and refused.
        const cached = await resolveCachedCustomer(env, org);
        if (!cached.ok) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                error: "no_subscription",
                message: "No active subscription found. Use action \"upgrade\" to subscribe.",
              }),
            }],
            isError: true,
          };
        }

        const session = await createPortalSession(env.STRIPE_SECRET_KEY, {
          customerId: cached.customerId,
          returnUrl: `${env.APP_URL}/dashboard`,
        });

        await audit(env.DB, auth.organizationId, auth.apiKeyId, "subscription.portal", "organization", auth.organizationId);

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              url: session.url,
              message: "Open this link to manage your subscription, update payment method, or cancel.",
            }),
          }],
        };
      }

      // --- UPGRADE ---
      const plan = params.plan === "team" ? "team" : "pro";

      // Same resolver the REST checkout uses. These two paths had drifted:
      // this one applied no seat floor, so an agent could buy the single-seat
      // "team" the web path refuses, and it quoted prices ($39/$49) that were
      // never real and are now off by 4-5x. A caller being an agent rather
      // than a browser is not a reason to sell different terms.
      const academic = await academicallyVerified(env.DB, auth.organizationId);
      const { priceId, minSeats, academic: eduPricing } = resolvePlanPrice(env, plan, {
        academicallyVerified: academic,
      });
      if (!priceId) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ error: "price_not_configured", message: `No price configured for plan "${plan}"` }),
          }],
          isError: true,
        };
      }

      // The same seat rule as REST: a whole number of Team seats, raised to
      // the minimum; Pro is one seat whatever was asked.
      const seats = checkoutQuantity(plan, params.quantity, minSeats);
      if (!seats.ok) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify(INVALID_QUANTITY) }],
          isError: true,
        };
      }
      const quantity = seats.quantity;

      const outcome = await checkoutForOrg(env, auth.organizationId, {
        priceId,
        quantity,
        adjustableQuantity: plan === "team",
        minQuantity: plan === "team" ? minSeats : undefined,
        successUrl: `${env.APP_URL}/upgrade/success?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${env.APP_URL}/pricing?upgrade=cancelled`,
      });
      if (outcome.kind === "error") {
        return {
          content: [{ type: "text" as const, text: JSON.stringify(outcome.body) }],
          isError: true,
        };
      }
      if (outcome.kind === "already_subscribed") {
        const portal = await createPortalSession(env.STRIPE_SECRET_KEY, {
          customerId: outcome.customerId,
          returnUrl: `${env.APP_URL}/dashboard`,
        });
        await audit(env.DB, auth.organizationId, auth.apiKeyId, "subscription.upgrade_redirect", "organization", auth.organizationId);
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              url: portal.url,
              already_subscribed: true,
              message: "You already have a subscription. Open this link to update your card or manage your plan.",
            }),
          }],
        };
      }

      await audit(env.DB, auth.organizationId, auth.apiKeyId, "subscription.checkout", "organization", auth.organizationId, { plan });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            url: outcome.url,
            plan,
            // Quote the real amount from the resolved price rather than a
            // hardcoded number that nothing updates when pricing changes.
            message:
              `Open this link to subscribe to the ${plan === "team" ? "Team" : "Pro"} plan` +
              (plan === "team"
                ? ` (${eduPricing ? "education pricing, " : ""}${quantity} seats minimum ${minSeats}).`
                : "."),
          }),
        }],
      };
    },
  );
}
