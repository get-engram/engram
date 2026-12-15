import { Hono } from "hono";
import { variant, monthly, available, plans, packs, prices } from "../services/capacity.js";
import { getUsage, getUsageHistory, getApiKeyCount, getSeatCount, getOrganizationById } from "@getengram/db";
import { checkFeatureAccess, storageLimitFor } from "../services/tier.js";
import { attachmentUsage } from "../services/attachments.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

const usage = new Hono<HonoEnv>();

// Current period usage
usage.get("/", async (c) => {
  const auth = c.get("auth");


  const [currentUsage, keyCount, seatCount, org] = await Promise.all([
    getUsage(c.env.DB, auth.organizationId),
    getApiKeyCount(c.env.DB, auth.organizationId),
    getSeatCount(c.env.DB, auth.organizationId),
    getOrganizationById(c.env.DB, auth.organizationId) as Promise<{
      capacity_plan?: string;
      seat_limit: number;
      stripe_subscription_id: string | null;
      grace_ends_at: string | null;
      messages_stored_total: number;
      payment_paused_tier: string | null;
    } | null>,
  ]);

  const u = currentUsage as {
    messages_stored: number;
    searches_run: number;
    api_requests?: number;
    chunks_indexed?: number;
    period: string;
  } | null;
  // For team tier, seat limit comes from Stripe subscription quantity
  const plan=variant(auth.tier,org);
  const limits=monthly(auth.tier,!!plan?.max,u);
  const offers=await available(c.env) ? Object.entries({...plans,...packs}).filter(([id])=>prices(c.env)[id]).map(([id,value])=>({id,...value})) : [];
  const seatLimit = limits.seats === -1 ? (org?.seat_limit ?? 1) : limits.seats;
  const storageLimit = storageLimitFor(auth.tier, org?.seat_limit ?? 1) + (plan?.storage ?? 0);

  return c.json({
    tier: auth.tier,
    capacity_plan: plan ? org?.capacity_plan : null, offers,
    has_subscription: !!org?.stripe_subscription_id,
    grace_ends_at: org?.grace_ends_at ?? null,
    // The paid plan paused for a failed renewal (engram#831), or null. The
    // dashboard offers the billing portal to update the card, not an
    // upgrade (engram#834).
    payment_paused_tier: org?.payment_paused_tier ?? null,
    period: u?.period ?? null,
    messages: {
      used: u?.messages_stored ?? 0,
      limit: limits.messages_per_month,
    },
    // Lifetime memory storage (engram#275) — the primary gate. Memory
    // never expires; it fills up. -1 limit = unlimited.
    storage: {
      used: org?.messages_stored_total ?? 0,
      limit: storageLimit,
    },
    // Monthly abuse guards on the two metered costs (engram#445/#451):
    // searches run, and chunks embedded (append + edit/delete re-index;
    // never refunded by deletes). -1 limit = unlimited.
    searches: {
      used: u?.searches_run ?? 0,
      limit: limits.searches_per_month,
    },
    indexing: {
      used: u?.chunks_indexed ?? 0,
      limit: limits.chunks_indexed_per_month,
    },
    // Data-plane requests (/mcp + /api/v1) this period (engram#287).
    api_requests: {
      used: u?.api_requests ?? 0,
    },
    // Images and files kept byte for byte (engram#829), in bytes. 0 limit =
    // the plan keeps notes only; -1 = unlimited.
    attachments: await attachmentUsage(c.env.DB, auth.organizationId, auth.tier, org?.seat_limit ?? 1).then(
      (a) => ({ used: a.used_bytes, limit: a.limit_bytes, max_file: a.max_file_bytes }),
    ),
    api_keys: {
      used: keyCount?.count ?? 0,
      limit: -1,
    },
    seats: {
      used: seatCount?.count ?? 0,
      limit: seatLimit,
    },
    features: {
      webhooks: limits.webhooks,
      usage_dashboard: limits.usage_dashboard,
    },
  });
});

// Usage history (paid plans, engram#766)
usage.get("/history", async (c) => {
  const auth = c.get("auth");

  if (!checkFeatureAccess(auth.tier, "usage_dashboard")) {
    return c.json({
      error: "feature_not_available",
      message: "The usage dashboard is available on paid plans. Upgrade at https://getengram.app/pricing",
      tier: auth.tier,
    }, 403);
  }

  const months = Number(c.req.query("months") || "6");
  const result = await getUsageHistory(c.env.DB, auth.organizationId, Math.min(months, 12));

  return c.json({ history: result.results });
});

export { usage };
