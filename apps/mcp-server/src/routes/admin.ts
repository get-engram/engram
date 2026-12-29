import { loadFailedPayments } from "../services/admin-failures.js";
import { Hono, type Context } from "hono";
import {
  getAuditLogs,
  revokeApiKeysByOrg,
  clearOAuthTokensByOrg,
  reconcileOrgCounters,
  listApiKeysForAdmin,
  getApiKeyById,
  revokeApiKey,
  reindexConversationTagsRange,
} from "@getengram/db";
import { compressContent, ENCODING_GZIP } from "../utils/compress.js";
import { audit } from "../services/audit.js";
import {
  scanContentIntegrity,
  SCAN_BATCH_DEFAULT,
  SCAN_BATCH_MAX,
} from "../services/content-integrity.js";
import { runReindexKept } from "../services/reindex-kept.js";
import { purgeDeletedOrganizations } from "../cron/purge-deleted.js";
import { pruneExpiredOAuthTokens } from "../cron/prune-oauth-tokens.js";
import { enforceAuditRetention, AUDIT_RETENTION_DAYS } from "../cron/audit-retention.js";
import { sendMaxoutNudges } from "../cron/maxout-nudge.js";
import { sendActivationNudges } from "../cron/activation-nudge.js";
import { sendRecallNudges } from "../cron/recall-nudge.js";
import { sendImportNudges } from "../cron/import-nudge.js";
import type { Env } from "../types.js";
import { sendDailyReport } from "../services/daily-report.js";
import { unsubscribeUrl } from "../services/secrets.js";
import { syncOrganizationFromStripe } from "../services/stripe-sync.js";
import { priceToTier, TEAM_MIN_SEATS } from "../services/stripe.js";
import { findPriceByLookupKey, createRecurringPrice, createOneTimePrice, deactivatePrice, reconcileProduct } from "../services/stripe.js";
import { readSubscriptions } from "../services/mrr.js";
import { holdsSubscription, summarizeAnnualPlans } from "../services/annual-plans.js";
import { loadSales } from "../services/sales.js";
import type { StripePrice } from "../services/stripe.js";
import {
  BLACK_FRIDAY_ENDS_AT_MS,
  BLACK_FRIDAY_LOOKUP_KEY,
  BLACK_FRIDAY_RETIRED_LOOKUP_KEY,
  BLACK_FRIDAY_UNIT_AMOUNT,
} from "../services/black-friday.js";
import {
  BLACK_FRIDAY_ENDS_TOMORROW,
  BLACK_FRIDAY_LAST_DAY,
  BLACK_FRIDAY_RESENDS,
  blackFridayOpens,
  runBlackFridayCampaign,
  runBlackFridayEndsTomorrow,
  runBlackFridayLastDay,
  runBlackFridayResend,
  sendBlackFridayEndsTomorrowTest,
  sendBlackFridayLastDayTest,
  sendBlackFridayResendTest,
} from "../services/black-friday-campaign.js";
import {
  ALL_BLACK_FRIDAY_REMINDERS,
  reminderCutoffMs,
  runBlackFridayReminder,
  sendBlackFridayReminderTest,
} from "../services/black-friday-reminders.js";
import { campaignRun, pauseCampaignRun, scheduleCampaignRun, startCampaignRun } from "../services/campaign-runs.js";
import { FINISH_SIGNUP_CAMPAIGNS, runFinishSignup, sendFinishSignupTest } from "../services/finish-signup-campaign.js";
import {
  ADMIN_TZ_OFFSET,
  loadFastMetrics,
  loadSlowMetrics,
} from "../services/admin-metrics.js";
import { drainBatch } from "../services/drain-batch.js";
import { loadConversationGrowth } from "../services/conversation-growth.js";
import { ftsRowid, orgFtsToken } from "@getengram/db";
import { loadChunkTexts } from "../services/chunk-store.js";
import {
  abortMove,
  catchUp,
  COPY_PAGE,
  COPY_PAGE_MAX,
  copyPage,
  currentMove,
  dropOldCopy,
  finishMove,
  withMoveCommand,
  MOVED_TABLES,
  MoveError,
  pauseMove,
  resumeMove,
  startMove,
  verifyMove,
  type MovedTable,
} from "../services/org-move.js";
import {
  chunkMoverName,
  databaseNamed,
  orgDatabases,
  orgSlices,
  shardConversationCounts,
  withShardCounts,
} from "../services/shards.js";
import { D1_MAX_BYTES, databaseSize, recentReadings, storageReport } from "../services/storage-watch.js";
import { PAID_TIERS, TIER_LIMITS, sqlTierList, type Tier } from "@getengram/shared";

type AdminEnv = { Bindings: Env };

export const admin = new Hono<AdminEnv>();

// ---------------------------------------------------------------------------
// GET /admin/metrics — Business metrics dashboard
//
// Two groups (engram#551): the cheap figures go to D1 as ONE batch, and the
// activation funnel + chunk count — ~1.7 s and ~6.5M rows read per run —
// come from a per-isolate cache refreshed every ten minutes that serves its
// last good figures while D1 is overloaded. The admin page polls this every
// 30 s; before, each poll was eight parallel statements including the
// heaviest in the codebase, and the resulting queue rejections (503) took
// the page down (engram-web#274).
// ---------------------------------------------------------------------------
admin.get("/metrics", async (c) => {
  const [{ fast, slow }, subscriptions, sales, failed_payments] = await Promise.all([
    (async () => {
      // Sequential on purpose: one D1 request in flight per call, not eight.
      // The per-organization figures add up every database (engram#394).
      const slices = await orgSlices(c.env);
      const fast = await loadFastMetrics(c.env.DB, slices);
      const slow = await loadSlowMetrics(c.env.DB, slices);
      return { fast, slow };
    })(),
    // Live MRR from Stripe. Shared with the daily report so the email and the
    // dashboard cannot drift apart — see services/mrr.ts for the at-risk logic.
    readSubscriptions(c.env),
    // Every payment to date, from Stripe, kept for a minute (services/sales.ts).
    loadSales(c.env),
    loadFailedPayments(c.env),
  ]);
  const mrr = subscriptions.mrr;

  return c.json({
    mrr,
    failed_payments,
    monthly_by_customer: subscriptions.monthlyByCustomer,
    // Accounts that paid once for a year (engram#768). The admin page counts
    // paying customers as committed subscriptions plus these, so
    // `also_monthly` is measured against the committed ones: an account
    // holding both is counted once.
    annual: summarizeAnnualPlans(
      fast.annual_plans,
      holdsSubscription(subscriptions.committedCustomers),
    ),
    sales,
    signups: fast.signups,
    active_users_30d: fast.active_users_30d,
    activation: slow.activation,
    // When the funnel (and storage.chunks) were computed: up to ten minutes
    // old normally, older while D1 is refusing the recompute.
    activation_computed_at: slow.computed_at,
    tiers: fast.tiers,
    referrals: fast.referrals,
    storage: {
      conversations: fast.conversations,
      messages: fast.messages,
      chunks: slow.chunks,
      api_keys: fast.api_keys,
    },
    today_signups: fast.today_signups,
  });
});

// ---------------------------------------------------------------------------
// GET /admin/timeseries?days=30 — daily counts for the admin trend chart:
// signups, cancellations (churned_at stamps), and net paid plans.
// Grouped in SQL over indexed date columns; owner's own orgs excluded so the
// lines show real customers only.
// ---------------------------------------------------------------------------
admin.get("/timeseries", async (c) => {
  const days = Math.min(Math.max(parseInt(c.req.query("days") ?? "30", 10) || 30, 7), 90);
  const since = `-${days} days`;

  const [signupRows, churnRows, paidRows] = await Promise.all([
    c.env.DB.prepare(
      `SELECT date(created_at, '${ADMIN_TZ_OFFSET}') AS d, COUNT(*) AS n FROM organizations
       WHERE deleted_at IS NULL AND COALESCE(referral_source,'') != 'internal'
         AND created_at >= datetime('now', ?)
       GROUP BY d`,
    ).bind(since).all<{ d: string; n: number }>(),
    c.env.DB.prepare(
      `SELECT date(churned_at, '${ADMIN_TZ_OFFSET}') AS d, COUNT(*) AS n FROM organizations
       WHERE churned_at IS NOT NULL AND deleted_at IS NULL
         AND COALESCE(referral_source,'') != 'internal'
         AND churned_at >= datetime('now', ?)
       GROUP BY d`,
    ).bind(since).all<{ d: string; n: number }>(),
    // Paid plans is a running total, so we need the current count plus the
    // per-day deltas to walk it backwards on the client.
    c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM organizations
       WHERE deleted_at IS NULL AND tier IN (${sqlTierList(PAID_TIERS)})
         AND COALESCE(referral_source,'') != 'internal'`,
    ).first<{ n: number }>(),
  ]);

  const signupMap = new Map((signupRows.results ?? []).map((r) => [r.d, r.n]));
  const churnMap = new Map((churnRows.results ?? []).map((r) => [r.d, r.n]));

  // Build a dense day list (zero-filled) oldest -> newest.
  const out: Array<{ date: string; signups: number; cancellations: number }> = [];
  // Day keys must be built on the SAME boundary the SQL grouped on
  // (ADMIN_TZ_OFFSET), or every bucket misses and the chart zero-fills.
  const TZ_SHIFT_MS = 6 * 3600 * 1000; // UTC-6, see ADMIN_TZ_OFFSET
  const today = new Date(Date.now() - TZ_SHIFT_MS);
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date(today.getTime() - i * 86400000);
    const key = dt.toISOString().slice(0, 10);
    out.push({
      date: key,
      signups: signupMap.get(key) ?? 0,
      cancellations: churnMap.get(key) ?? 0,
    });
  }

  return c.json({ days, paid_now: paidRows?.n ?? 0, series: out });
});

// ---------------------------------------------------------------------------
// GET /admin/conversation-growth — conversations created per day since the
// first one, with the running total, for the admin's growth chart. Cached
// for ten minutes per isolate (see services/conversation-growth.ts).
// ---------------------------------------------------------------------------
admin.get("/conversation-growth", async (c) => {
  return c.json(await loadConversationGrowth(c.env));
});

// ---------------------------------------------------------------------------
// GET /admin/users — List all orgs with usage stats
// ---------------------------------------------------------------------------
admin.get("/users", async (c) => {
  const sort = c.req.query("sort") || "created_at";
  const order = c.req.query("order") === "asc" ? "ASC" : "DESC";
  // 500 was too low to pull the whole base in one call once signups passed it,
  // which silently truncated ad-hoc analysis (segment percentages computed on
  // the newest 500 skew heavily toward not-yet-activated accounts). 5,000 is
  // comfortably above current scale while still bounding the response; page
  // with `offset` beyond that.
  const limit = Math.min(Number(c.req.query("limit") || "100"), 5000);
  const offset = Number(c.req.query("offset") || "0");

  const allowedSort: Record<string, string> = {
    created_at: "o.created_at",
    total_messages: "total_messages",
    conversations: "conversations",
    email: "o.email",
    // Without this the Country header renders as sortable but silently falls
    // back to created_at — the allowlist is what makes the sort real.
    country: "o.country",
    referral_source: "o.referral_source",
  };
  const sortCol = allowedSort[sort] ?? "o.created_at";

  // An organization's conversations can be in a shard (engram#394). The
  // join below counts only those the main database is home to; the shards'
  // are added after. Sorting by a count then needs every row before the
  // page is cut, so that one case reads the whole list.
  const slices = await orgSlices(c.env);
  const own = slices.find((s) => s.binding === "DB");
  const shards = slices.filter((s) => s.binding !== "DB");
  const cutInJs = shards.length > 0 && (sortCol === "total_messages" || sortCol === "conversations");

  const result = await c.env.DB.prepare(`
    SELECT
      o.id,
      o.name,
      o.email,
      o.tier,
      o.referral_source,
      o.country,
      o.stripe_customer_id,
      o.created_at,
      o.cancel_at_period_end,
      o.churned_at,
      -- The counter that ACTUALLY gates saving (and drives the maxout nudge).
      -- total_messages below is derived from conversation counts and can
      -- disagree with it — surfacing both makes that drift visible instead of
      -- silently misreporting who is at the storage cap.
      o.messages_stored_total,
      o.capacity_plan,
      COALESCE(m.embedding_chars,0) AS embedding_chars,
      COALESCE(m.embedding_vectors,0) AS embedding_vectors,
      COALESCE(m.searches_run,0) AS monthly_searches,
      COALESCE(m.chunks_indexed,0) AS monthly_chunks,
      (SELECT COALESCE(SUM(size_bytes),0) FROM attachments WHERE organization_id=o.id) AS file_bytes,
      (SELECT COALESCE(SUM(cents),0) FROM import_purchases WHERE organization_id=o.id AND refunded=0 AND period=strftime('%Y-%m','now')) AS import_cents,
      o.maxout_nudged_at,
      o.digest_opt_out,
      -- When the account's prepaid plan runs out (engram#768): set only
      -- while a plan it paid for is what puts it on its tier. One probe of
      -- idx_prepaid_plans_org per account.
      (
        SELECT MAX(p.ends_at) FROM prepaid_plans p
        WHERE p.org_id = o.id AND p.tier = o.tier AND p.ends_at > datetime('now')
      ) as annual_ends_at,
      COUNT(c.id) as conversations,
      COALESCE(SUM(c.message_count), 0) as total_messages
    FROM organizations o
    LEFT JOIN usage m ON m.organization_id=o.id AND m.period=strftime('%Y-%m','now')
    LEFT JOIN conversations c ON c.organization_id = o.id${own?.and("c.organization_id") ?? ""}
    WHERE o.deleted_at IS NULL
    GROUP BY o.id
    ORDER BY ${sortCol} ${order}
    ${cutInJs ? "" : "LIMIT ? OFFSET ?"}
  `)
    .bind(...(cutInJs ? [] : [limit, offset]))
    .all<{
      id: string;
      name: string;
      email: string | null;
      tier: string;
      referral_source: string | null;
      country: string | null;
      stripe_customer_id: string | null;
      created_at: string;
      cancel_at_period_end: number;
      churned_at: string | null;
      annual_ends_at: string | null;
      conversations: number;
      total_messages: number;
    }>();

  const users =
    shards.length === 0
      ? (result.results ?? [])
      : withShardCounts(
          result.results ?? [],
          await shardConversationCounts(slices),
          cutInJs ? { key: sortCol as "conversations" | "total_messages", ascending: order === "ASC", offset, limit } : undefined,
        );

  const total = await c.env.DB.prepare(
    "SELECT COUNT(*) as count FROM organizations WHERE deleted_at IS NULL"
  ).first<{ count: number }>();

  const returned = users.length;
  const totalCount = total?.count ?? 0;
  return c.json({
    users,
    total: totalCount,
    limit,
    offset,
    // Explicit so a truncated page can't be mistaken for the whole base —
    // that silently skewed segment analysis when the cap was 500.
    has_more: offset + returned < totalCount,
  });
});

// ---------------------------------------------------------------------------
// PATCH /admin/users/:id — Update a user's tier
//
// The seat limit is written with the tier (engram#846). Stripe sets it from
// the subscription's quantity, but a plan given by hand has no subscription,
// and the invite check and Team's pooled storage both read seat_limit. A
// tier-only update left a Team or Enterprise org at one seat. So team and
// enterprise need `seat_limit`, and every other tier is one seat.
// ---------------------------------------------------------------------------
const MAX_ADMIN_SEAT_LIMIT = 100_000;

admin.patch("/users/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req
    .json<{ tier?: string; seat_limit?: unknown; retention_policy_days?: number | null }>()
    .catch(() => ({} as { tier?: string; seat_limit?: unknown; retention_policy_days?: number | null }));
  const tier = body.tier;

  if (tier && ["free", "pro", "student", "team", "enterprise"].includes(tier)) {
    // The plans with more than one seat: team and enterprise.
    const seated = TIER_LIMITS[tier as Tier].seats !== 1;
    const min = tier === "team" ? TEAM_MIN_SEATS : 1;
    let seatLimit = 1;
    if (seated) {
      if (body.seat_limit === undefined || body.seat_limit === null) {
        return c.json(
          { error: "seat_limit_required", message: `Give seat_limit (at least ${min}) when moving an org to ${tier}.`, min },
          400,
        );
      }
      const n = body.seat_limit;
      if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > MAX_ADMIN_SEAT_LIMIT) {
        return c.json({ error: "invalid_seat_limit", min, max: MAX_ADMIN_SEAT_LIMIT }, 400);
      }
      seatLimit = n;
    } else if (body.seat_limit !== undefined && body.seat_limit !== null && body.seat_limit !== 1) {
      return c.json({ error: "invalid_seat_limit", message: `${tier} is a one-seat plan.`, min: 1, max: 1 }, 400);
    }
    await c.env.DB.prepare(
      "UPDATE organizations SET tier = ?, seat_limit = ? WHERE id = ?"
    ).bind(tier, seatLimit, id).run();
    await audit(c.env.DB, id, "admin", "admin.user.tier_change", undefined, undefined, { tier, seat_limit: seatLimit });
    return c.json({ updated: true, id, tier, seat_limit: seatLimit });
  }

  // Custom retention policy (engram#289) — enterprise contracts only.
  // null clears the policy (memory never expires again); an integer ≥ 7
  // sets the idle-conversation purge window in days.
  if ("retention_policy_days" in body) {
    const days = body.retention_policy_days;
    if (days !== null && (!Number.isInteger(days) || (days as number) < 7)) {
      return c.json({ error: "invalid_retention_policy_days", min: 7 }, 400);
    }
    await c.env.DB.prepare(
      "UPDATE organizations SET retention_policy_days = ? WHERE id = ?"
    ).bind(days, id).run();
    await audit(c.env.DB, id, "admin", "admin.user.retention_change", undefined, undefined, { retention_policy_days: days });
    return c.json({ updated: true, id, retention_policy_days: days });
  }

  return c.json({ error: "invalid_tier" }, 400);
});

// ---------------------------------------------------------------------------
// POST /admin/run-purge — trigger the GDPR purge on demand (same code the
// nightly cron runs). Resumable + bounded, so calling it repeatedly drains a
// large backlog. Lets an operator verify erasure completed rather than waiting
// for 03:00, and force a purge after a fix.
// ---------------------------------------------------------------------------
admin.post("/run-purge", async (c) => {
  const failures: Array<{ id: string; error: string }> = [];
  const purged = await purgeDeletedOrganizations(c.env, failures);
  return c.json({ ok: true, fully_purged: purged, failures });
});

// ---------------------------------------------------------------------------
// POST /admin/users/:id/reconcile-counters — heal a drifted org
// Recompute messages_stored_total + conversation_count from the actual rows.
// Fixes pre-existing drift (e.g. the ~75k undercount an org-merge left behind)
// without waiting for another merge to run.
// ---------------------------------------------------------------------------
admin.post("/users/:id/reconcile-counters", async (c) => {
  const id = c.req.param("id");
  await reconcileOrgCounters(c.env.DB, id, (await orgDatabases(c.env, id)).data);
  const row = await c.env.DB.prepare(
    "SELECT messages_stored_total, conversation_count FROM organizations WHERE id = ?",
  ).bind(id).first<{ messages_stored_total: number; conversation_count: number }>();
  return c.json({ reconciled: true, id, ...row });
});

// ---------------------------------------------------------------------------
// DELETE /admin/users/:id — Soft-delete a user
// ---------------------------------------------------------------------------
admin.delete("/users/:id", async (c) => {
  const id = c.req.param("id");
  await c.env.DB.prepare(
    "UPDATE organizations SET deleted_at = datetime('now') WHERE id = ?"
  ).bind(id).run();
  // Admin/compliance deletion cuts access IMMEDIATELY — unlike the
  // self-service delete (which keeps the key working so the owner can
  // /restore), an operator deleting an org expects the credentials dead now.
  await revokeApiKeysByOrg(c.env.DB, id);
  await clearOAuthTokensByOrg(c.env.DB, id);
  await audit(c.env.DB, id, "admin", "admin.user.delete");
  return c.json({ deleted: true, id, credentials_revoked: true });
});

// ---------------------------------------------------------------------------
// GET /admin/users/:id/keys — an org's API keys for support (engram#506).
// Prefix, name, seat, usage and revoked state only — the hash never leaves
// the row, and the raw key was never stored.
// ---------------------------------------------------------------------------
admin.get("/users/:id/keys", async (c) => {
  const id = c.req.param("id");
  const result = await listApiKeysForAdmin(c.env.DB, id);
  return c.json({ keys: result.results, count: result.results.length });
});

// ---------------------------------------------------------------------------
// DELETE /admin/users/:id/keys/:keyId — revoke ONE key (engram#506).
// The proportionate answer to "I leaked a key and can't revoke it": before
// this the only operator lever was DELETE /users/:id, which soft-deletes the
// whole org. Org-scoped lookup first, so a key id from some other org 404s
// instead of being revoked under the wrong audit trail.
// ---------------------------------------------------------------------------
admin.delete("/users/:id/keys/:keyId", async (c) => {
  const id = c.req.param("id");
  const keyId = c.req.param("keyId");
  const row = await getApiKeyById(c.env.DB, keyId, id);
  if (!row) return c.json({ error: "not_found", message: "No such key in this organization." }, 404);
  if (row.revoked_at) {
    return c.json({ revoked: true, id: keyId, already_revoked: true, revoked_at: row.revoked_at });
  }
  await revokeApiKey(c.env.DB, keyId, id);
  await audit(c.env.DB, id, "admin", "admin.key.revoke", "api_key", keyId, {
    seat_id: row.seat_id,
  });
  return c.json({ revoked: true, id: keyId, already_revoked: false });
});

// ---------------------------------------------------------------------------
// POST /admin/users/:id/grant-pro — Give a user pro with a grace period
// ---------------------------------------------------------------------------
admin.post("/users/:id/grant-pro", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ days?: number }>().catch(() => ({}));
  const days = (body as { days?: number }).days ?? 14;

  await c.env.DB.prepare(
    "UPDATE organizations SET tier = 'pro', grace_ends_at = datetime('now', ? || ' days') WHERE id = ?"
  ).bind(days, id).run();

  const org = await c.env.DB.prepare(
    "SELECT tier, grace_ends_at FROM organizations WHERE id = ?"
  ).bind(id).first<{ tier: string; grace_ends_at: string }>();

  await audit(c.env.DB, id, "admin", "admin.user.grant_pro", undefined, undefined, { days });
  return c.json({ granted: true, id, tier: "pro", grace_ends_at: org?.grace_ends_at });
});

// ---------------------------------------------------------------------------
// POST /admin/comp-internal — cancel Stripe subscriptions for the owner's OWN
// accounts and comp them so they keep their current tier (stops self-charges,
// removes them from real revenue). Target orgs are those already tagged
// referral_source='internal', PLUS any emails passed in the request body — the
// personal emails are supplied at call time and never stored in the repo.
// On execute it also tags each matched org referral_source='internal' so the
// external-MRR exclusion stays data-driven. ?dry_run=1 previews without change.
// ---------------------------------------------------------------------------
admin.post("/comp-internal", async (c) => {
  const dryRun = c.req.query("dry_run") === "1" || c.req.query("dry_run") === "true";
  if (!c.env.STRIPE_SECRET_KEY) return c.json({ error: "no_stripe_key" }, 500);

  const body = await c.req.json<{ emails?: string[] }>().catch(() => ({}) as { emails?: string[] });
  const emails = (body.emails ?? []).filter((e) => typeof e === "string" && e.includes("@"));
  const emailClause = emails.length ? ` OR email IN (${emails.map(() => "?").join(",")})` : "";

  const orgs = await c.env.DB.prepare(
    `SELECT id, email, tier, stripe_customer_id FROM organizations
     WHERE stripe_customer_id IS NOT NULL AND deleted_at IS NULL
       AND (referral_source = 'internal'${emailClause})`,
  ).bind(...emails).all<{ id: string; email: string | null; tier: string; stripe_customer_id: string }>();

  const out: Array<Record<string, unknown>> = [];
  for (const org of orgs.results ?? []) {
    const subsRes = await fetch(
      `https://api.stripe.com/v1/subscriptions?customer=${org.stripe_customer_id}&status=active&limit=10`,
      { headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` } },
    );
    const subs = subsRes.ok ? ((await subsRes.json()) as { data: Array<{ id: string }> }).data : [];
    const subIds = subs.map((s) => s.id);

    if (!dryRun) {
      // Tag internal (data-driven external-MRR exclusion, no emails in code) +
      // far-future grace so the cancellation webhook and reconcile cron keep
      // the tier after the sub is gone.
      await c.env.DB.prepare(
        "UPDATE organizations SET referral_source = 'internal', grace_ends_at = datetime('now', '+100 years'), cancel_at_period_end = 0 WHERE id = ?",
      ).bind(org.id).run();
      for (const sid of subIds) {
        await fetch(`https://api.stripe.com/v1/subscriptions/${sid}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` },
        });
      }
    }
    out.push({
      org_id: org.id,
      email: org.email,
      tier: org.tier,
      customer: org.stripe_customer_id,
      active_subscriptions: subIds,
      action: dryRun ? "would_cancel_and_comp" : (subIds.length ? "canceled_and_comped" : "tagged_internal_no_sub"),
    });
  }
  if (!dryRun && out.length > 0) {
    // Org-agnostic operator action — console, not the org-scoped audit_log
    // (see the email_log wipe above for why a synthetic org id can't be used).
    console.warn(`[admin] comp_internal executed: orgs_matched=${out.length}`);
  }
  return c.json({ dry_run: dryRun, orgs_matched: out.length, orgs: out });
});

// ---------------------------------------------------------------------------
// GET /admin/users/:id/stripe — Check what Stripe says vs what DB says
// ---------------------------------------------------------------------------
admin.get("/users/:id/stripe", async (c) => {
  const id = c.req.param("id");
  const org = await c.env.DB.prepare(
    "SELECT id, name, email, tier, stripe_customer_id, stripe_subscription_id FROM organizations WHERE id = ?"
  ).bind(id).first<{
    id: string; name: string; email: string | null; tier: string;
    stripe_customer_id: string | null; stripe_subscription_id: string | null;
  }>();
  if (!org) return c.json({ error: "not_found" }, 404);

  const result: Record<string, unknown> = {
    db: {
      id: org.id, name: org.name, email: org.email,
      tier: org.tier, stripe_customer_id: org.stripe_customer_id,
      stripe_subscription_id: org.stripe_subscription_id,
    },
    stripe: null as unknown,
    mismatch: false,
  };

  if (org.stripe_customer_id && c.env.STRIPE_SECRET_KEY) {
    const subsRes = await fetch(
      `https://api.stripe.com/v1/subscriptions?customer=${org.stripe_customer_id}&status=all&limit=10`,
      { headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` } },
    );
    if (subsRes.ok) {
      const subs = await subsRes.json() as {
        data: Array<{
          id: string; status: string;
          items: { data: Array<{ price: { id: string }; quantity: number }> };
          metadata: Record<string, string>;
          created: number;
          trial_start: number | null;
          trial_end: number | null;
          cancel_at_period_end: boolean;
          cancel_at: number | null;
          canceled_at: number | null;
          current_period_end: number | null;
        }>;
      };
      const stripeSubs = subs.data.map((s) => ({
        id: s.id,
        status: s.status,
        price_id: s.items?.data?.[0]?.price?.id,
        quantity: s.items?.data?.[0]?.quantity,
        metadata: s.metadata,
        created: new Date(s.created * 1000).toISOString(),
        trial_start: s.trial_start ? new Date(s.trial_start * 1000).toISOString() : null,
        trial_end: s.trial_end ? new Date(s.trial_end * 1000).toISOString() : null,
        cancel_at_period_end: s.cancel_at_period_end,
        cancel_at: s.cancel_at ? new Date(s.cancel_at * 1000).toISOString() : null,
        canceled_at: s.canceled_at ? new Date(s.canceled_at * 1000).toISOString() : null,
        current_period_end: s.current_period_end ? new Date(s.current_period_end * 1000).toISOString() : null,
      }));
      result.stripe = { customer_id: org.stripe_customer_id, subscriptions: stripeSubs };

      // Detect mismatch: Stripe has active/trialing sub but DB says free
      const activeSub = subs.data.find((s) => s.status === "active" || s.status === "trialing");
      if (activeSub && org.tier === "free") {
        result.mismatch = true;
        result.expected_tier =
          priceToTier(c.env, activeSub.items?.data?.[0]?.price?.id) ?? "pro";
      }
    }
  }

  return c.json(result);
});

// ---------------------------------------------------------------------------
// POST /admin/users/:id/sync-stripe — Fix DB tier from actual Stripe state
// ---------------------------------------------------------------------------
admin.post("/users/:id/sync-stripe", async (c) => {
  const id = c.req.param("id");
  const org = await c.env.DB.prepare(
    "SELECT id, tier, stripe_customer_id, grace_ends_at FROM organizations WHERE id = ?"
  ).bind(id).first<{ id: string; tier: string; stripe_customer_id: string | null; grace_ends_at: string | null }>();
  if (!org) return c.json({ error: "not_found" }, 404);

  // Shared, evidence-only reconcile logic (also used by the reconcile cron).
  // Never downgrades on an empty Stripe result, in dunning, on a comp/grace, or
  // for enterprise — see syncOrganizationFromStripe for the guardrails.
  const result = await syncOrganizationFromStripe(c.env, org);
  if (!result.synced) {
    // manual_tier / in_dunning are deliberate no-ops, not errors → 200.
    const code =
      result.reason === "no_stripe_customer" ? 400 :
      result.reason === "stripe_api_error" ? 502 :
      result.reason === "no_subscriptions_returned" ? 409 :
      // D1 and Stripe disagree about whose customer this is: the link was
      // removed (foreign) or is left to the org's next billing action (missing).
      result.reason === "foreign_customer" ? 409 :
      result.reason === "customer_missing" ? 409 :
      200;
    return c.json(result, code);
  }
  return c.json(result);
});

// ---------------------------------------------------------------------------
// POST /admin/stripe/ensure-student-price — create the $3/mo Student price
//
// Student pricing shipped with every code path in place except the Stripe
// price itself, because the Stripe CLI's restricted key lacks product_write.
// The worker's STRIPE_SECRET_KEY has it, so the price is created here, with
// the lookup_key and metadata[tier] the billing webhook's tier mapping
// expects. Idempotent: returns the existing price if one already carries the
// lookup key, and never mutates it. The returned id still has to be set as
// the STRIPE_PRICE_ID_STUDENT secret — this endpoint deliberately cannot
// write its own configuration.
// ---------------------------------------------------------------------------
const STUDENT_LOOKUP_KEY = "student_monthly";
const STUDENT_UNIT_AMOUNT = 300; // $3.00/month
const STUDENT_PRODUCT = {
  name: "Engram Student",
  description:
    "Pro entitlements at student pricing. Requires a verified university email address; re-verified yearly.",
};

// ---------------------------------------------------------------------------
// POST /admin/stripe/ensure-team-price — move Team to $9/seat
//
// Stripe prices are immutable, so a price change is a NEW price; the lookup
// key is transferred so `team_monthly` keeps meaning "the current Team
// price" rather than leaving two prices where it is ambiguous. Idempotent:
// if team_monthly already points at a $9 price this returns it untouched.
//
// Safe to run because nobody is on the old price — at the time of the change
// Stripe held two CANCELED team subscriptions and zero active ones.
// ---------------------------------------------------------------------------
const TEAM_LOOKUP_KEY = "team_monthly";
const TEAM_UNIT_AMOUNT = 900; // $9.00/seat/month
const TEAM_PRODUCT = {
  name: "Engram Team",
  description:
    "Shared memory for a team. 1,000,000 messages per seat, pooled across the org, plus webhooks and a usage dashboard. Minimum 2 seats.",
};

admin.post("/stripe/ensure-team-price", async (c) => {
  const secretKey = c.env.STRIPE_SECRET_KEY;
  if (!secretKey) return c.json({ error: "stripe_not_configured" }, 500);
  try {
    const existing = await findPriceByLookupKey(secretKey, TEAM_LOOKUP_KEY);
    if (existing && existing.unit_amount === TEAM_UNIT_AMOUNT) {
      const updated = await reconcileProduct(secretKey, existing.product, TEAM_PRODUCT);
      return c.json({
        created: false,
        price_id: existing.id,
        unit_amount: existing.unit_amount,
        product_updated: updated,
        configured: c.env.STRIPE_PRICE_ID_TEAM === existing.id,
      });
    }
    const price = await createRecurringPrice(secretKey, {
      productName: TEAM_PRODUCT.name,
      productDescription: TEAM_PRODUCT.description,
      tier: "team",
      unitAmount: TEAM_UNIT_AMOUNT,
      lookupKey: TEAM_LOOKUP_KEY,
      nickname: "Team monthly (per seat)",
      transferLookupKey: Boolean(existing),
    });
    return c.json({
      created: true,
      price_id: price.id,
      unit_amount: price.unit_amount,
      replaced: existing?.id ?? null,
      configured: false,
      next_step: "wrangler secret put STRIPE_PRICE_ID_TEAM",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[admin] ensure-team-price failed: ${message}`);
    return c.json({ error: "stripe_error", message }, 502);
  }
});

// Education Team: Team entitlements at the academic per-seat price. Applied
// automatically when the org has a verified university address — see
// resolvePlanPrice. $3/seat matches the Student price, keeping the whole
// catalogue "one price per person": $9 for anyone, $3 if you are academic.
const EDU_TEAM_LOOKUP_KEY = "edu_team_monthly";
const EDU_TEAM_UNIT_AMOUNT = 300; // $3.00/seat/month
const EDU_TEAM_PRODUCT = {
  name: "Engram Education Team",
  description:
    "Team for departments, labs and research groups. Shared memory pooled across seats, webhooks and a usage dashboard, at academic pricing. Requires a verified university email, re-verified yearly. Minimum 2 seats.",
};

admin.post("/stripe/ensure-edu-team-price", async (c) => {
  const secretKey = c.env.STRIPE_SECRET_KEY;
  if (!secretKey) return c.json({ error: "stripe_not_configured" }, 500);
  try {
    const existing = await findPriceByLookupKey(secretKey, EDU_TEAM_LOOKUP_KEY);
    if (existing && existing.unit_amount === EDU_TEAM_UNIT_AMOUNT) {
      const updated = await reconcileProduct(secretKey, existing.product, EDU_TEAM_PRODUCT);
      return c.json({
        created: false,
        price_id: existing.id,
        unit_amount: existing.unit_amount,
        product_updated: updated,
        configured: c.env.STRIPE_PRICE_ID_EDU_TEAM === existing.id,
      });
    }
    const price = await createRecurringPrice(secretKey, {
      productName: EDU_TEAM_PRODUCT.name,
      productDescription: EDU_TEAM_PRODUCT.description,
      tier: "team",
      unitAmount: EDU_TEAM_UNIT_AMOUNT,
      lookupKey: EDU_TEAM_LOOKUP_KEY,
      nickname: "Education Team monthly (per seat)",
      transferLookupKey: Boolean(existing),
    });
    return c.json({
      created: true,
      price_id: price.id,
      unit_amount: price.unit_amount,
      configured: false,
      next_step: "wrangler secret put STRIPE_PRICE_ID_EDU_TEAM",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[admin] ensure-edu-team-price failed: ${message}`);
    return c.json({ error: "stripe_error", message }, 502);
  }
});

// ---------------------------------------------------------------------------
// POST /admin/stripe/ensure-black-friday-price — one year of Pro, paid once
// (engram#763)
//
// A one-time $27 price on a product of its own, so Checkout and the receipt
// say "one year" and there is nothing that can renew. Idempotent by lookup
// key. The returned id has to be set as the STRIPE_PRICE_ID_PRO_YEAR_BF
// secret: until then the offer is not sold.
//
// It also switches off the offer's first form, a $27-a-year subscription
// price that was never sold, so nothing can be bought at it by mistake.
// ---------------------------------------------------------------------------
admin.post("/stripe/ensure-black-friday-price", async (c) => {
  const secretKey = c.env.STRIPE_SECRET_KEY;
  if (!secretKey) return c.json({ error: "stripe_not_configured" }, 500);

  try {
    const describe = (price: StripePrice) => ({
      price_id: price.id,
      unit_amount: price.unit_amount,
      currency: price.currency,
      // null = paid once. Anything else here would be a subscription price.
      interval: price.recurring?.interval ?? null,
      livemode: price.livemode,
      product: price.product,
      ends_at: new Date(BLACK_FRIDAY_ENDS_AT_MS).toISOString(),
    });

    const retired = await findPriceByLookupKey(secretKey, BLACK_FRIDAY_RETIRED_LOOKUP_KEY);
    if (retired) await deactivatePrice(secretKey, retired.id);
    const retiredNote = { retired_subscription_price: retired?.id ?? null };

    const existing = await findPriceByLookupKey(secretKey, BLACK_FRIDAY_LOOKUP_KEY);
    if (existing) {
      return c.json({
        created: false,
        ...describe(existing),
        ...retiredNote,
        configured: c.env.STRIPE_PRICE_ID_PRO_YEAR_BF === existing.id,
      });
    }
    const price = await createOneTimePrice(secretKey, {
      productName: "Engram Pro, one year",
      productDescription:
        "One year of Engram Pro for a single payment. It does not renew: after a year the account goes back to the free plan unless you subscribe.",
      unitAmount: BLACK_FRIDAY_UNIT_AMOUNT,
      lookupKey: BLACK_FRIDAY_LOOKUP_KEY,
      nickname: "Pro one year, paid once, Black Friday 2026",
    });
    return c.json({
      created: true,
      ...describe(price),
      ...retiredNote,
      configured: false,
      next_step: "wrangler secret put STRIPE_PRICE_ID_PRO_YEAR_BF",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[admin] ensure-black-friday-price failed: ${message}`);
    return c.json({ error: "stripe_error", message }, 502);
  }
});

// ---------------------------------------------------------------------------
// POST /admin/campaigns/black-friday — the Black Friday email (engram#763)
//
// Body: { dry_run: true } counts who is still owed the email and sends
// nothing. { test_to, test_org } sends one copy and records nothing.
// { send: true, limit } sends the next batch (20 by default, 50 at most).
// Anything else is refused, so an empty or mistyped body cannot send mail.
// ---------------------------------------------------------------------------
admin.post("/campaigns/black-friday", async (c) => {
  const body = await c.req
    .json<{ dry_run?: unknown; send?: unknown; limit?: unknown; test_to?: unknown; test_org?: unknown }>()
    .catch(() => ({}) as Record<string, undefined>);
  const isTest = body.test_to !== undefined || body.test_org !== undefined;
  const modes = [body.dry_run === true, body.send === true, isTest].filter(Boolean).length;
  if (modes !== 1) {
    return c.json(
      { error: "bad_request", message: "Send exactly one of: dry_run: true, send: true, or test_to with test_org." },
      400,
    );
  }
  const result = await runBlackFridayCampaign(c.env, {
    dryRun: body.dry_run === true,
    limit: typeof body.limit === "number" ? body.limit : undefined,
    testTo: typeof body.test_to === "string" ? body.test_to : isTest ? "" : undefined,
    testOrg: typeof body.test_org === "string" ? body.test_org : isTest ? "" : undefined,
  });
  if ("error" in result) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json(result);
});

// ---------------------------------------------------------------------------
// /admin/campaigns/black-friday-resend — the Black Friday email again, to the
// addresses the first one went to that have not opened it (engram#773).
// /admin/campaigns/black-friday-third — the same email once more, to those
// addresses that have opened neither email (engram#775).
// /admin/campaigns/black-friday-fourth — and again, to those that have
// opened none of the three (engram#783).
//
// Only a test copy is sent from here. Once started, the worker's two-minute
// cron sends the email in batches until nobody is left (campaign-runs.ts).
//
// GET: who is still owed it, what has been sent, and the run.
// POST { start: true }: start the run, or start it again after a pause.
//   Refused once the offer has ended, while mail is not configured, or
//   while another campaign is running.
// POST { pause: true }: stop after the batch being sent, if any.
// POST { test_to: "hello@getengram.app" }: one test copy, to that address
//   only, with its own account's name and links. Recorded nowhere.
// Any other body is refused.
// ---------------------------------------------------------------------------
for (const campaign of BLACK_FRIDAY_RESENDS) {
  admin.get(`/campaigns/${campaign}`, async (c) => {
    const count = await runBlackFridayResend(c.env, { campaign, dryRun: true });
    if ("error" in count) return c.json({ error: count.error, message: count.message }, count.status);
    const opens = await blackFridayOpens(c.env);
    return c.json({
      campaign,
      owed: count.owed,
      first_send: opens.first_send,
      opened: opens.opened,
      recorded: count.recorded,
      run: await campaignRun(c.env, campaign),
    });
  });

  admin.post(`/campaigns/${campaign}`, async (c) => {
    const parsed: unknown = await c.req.json().catch(() => null);
    const body = (parsed !== null && typeof parsed === "object" ? parsed : {}) as {
      start?: unknown;
      pause?: unknown;
      test_to?: unknown;
    };
    const modes = [body.start === true, body.pause === true, typeof body.test_to === "string"].filter(Boolean).length;
    if (modes !== 1) {
      return c.json(
        { error: "bad_request", message: "Send exactly one of: start: true, pause: true or test_to: <address>." },
        400,
      );
    }
    if (body.pause === true) return c.json(await pauseCampaignRun(c.env, campaign));
    if (typeof body.test_to === "string") {
      const test = await sendBlackFridayResendTest(c.env, body.test_to);
      if ("error" in test) return c.json({ error: test.error, message: test.message }, test.status);
      return c.json(test);
    }
    const started = await startCampaignRun(c.env, campaign);
    if ("error" in started) return c.json({ error: started.error, message: started.message }, started.status);
    const count = await runBlackFridayResend(c.env, { campaign, dryRun: true });
    return c.json({ run: started.run, owed: "error" in count ? null : count.owed });
  });
}

/**
 * A UTC time written out with its Z, such as 2026-11-27T14:00:00Z, in ms
 * since the epoch; null for anything else. The Z is required, so a time is
 * never read in some other zone by mistake. A date that does not exist
 * (November 31) is refused, not moved to the next month.
 */
function utcTime(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{3})?)?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 16) === value.slice(0, 16) ? ms : null;
}

// ---------------------------------------------------------------------------
// /admin/campaigns/black-friday-last-day — the last-day email (engram#785):
// a different email, which says the offer ends today, to the addresses the
// first one went to that could still buy, opened or not (engram#791).
//
// It goes out on the offer's last day only, and only a test copy is sent
// from here. The worker's two-minute cron sends it in batches until nobody
// is left (campaign-runs.ts): from when the run is started, or by itself
// from a time set in advance.
//
// GET: who is still owed it, what has been sent, and the run. The run's
//   start_at is the time a scheduled run starts.
// POST { schedule_at: "2026-11-27T14:00:00Z" }: have the run start by itself
//   at that UTC time, or move the time it has. Refused for a time that has
//   passed, is before the offer's last day or after its end, and while the
//   run is running.
// POST { start: true }: start the run now, or start it again after a pause.
//   Refused before the offer's last day, once the offer has ended, while
//   mail is not configured, or while another campaign is running.
// POST { pause: true }: stop after the batch being sent, if any. Cancels a
//   scheduled start.
// POST { test_to: "hello@getengram.app" }: one test copy, to that address
//   only, on any day while the offer is open. Recorded nowhere.
// Any other body is refused. So is one that has two of these keys, whatever
// the second one holds.
//
// /admin/campaigns/black-friday-ends-tomorrow — the "ends tomorrow" email
// (engram#793), with the same routes: a different email again, to the
// addresses the resends go to (opened no Black Friday email). It is sent
// only BEFORE the last day, so start, schedule and test are refused from
// then on.
// ---------------------------------------------------------------------------
const SCHEDULED_FOLLOW_UPS = [
  { campaign: BLACK_FRIDAY_LAST_DAY, run: runBlackFridayLastDay, test: sendBlackFridayLastDayTest },
  { campaign: BLACK_FRIDAY_ENDS_TOMORROW, run: runBlackFridayEndsTomorrow, test: sendBlackFridayEndsTomorrowTest },
] as const;

for (const followUp of SCHEDULED_FOLLOW_UPS) {
  admin.get(`/campaigns/${followUp.campaign}`, async (c) => {
    const count = await followUp.run(c.env, { dryRun: true });
    if ("error" in count) return c.json({ error: count.error, message: count.message }, count.status);
    const opens = await blackFridayOpens(c.env);
    return c.json({
      campaign: followUp.campaign,
      owed: count.owed,
      first_send: opens.first_send,
      opened: opens.opened,
      recorded: count.recorded,
      run: await campaignRun(c.env, followUp.campaign),
    });
  });

  admin.post(`/campaigns/${followUp.campaign}`, async (c) => {
    const campaign = followUp.campaign;
    const parsed: unknown = await c.req.json().catch(() => null);
    const body = (parsed !== null && typeof parsed === "object" ? parsed : {}) as {
      start?: unknown;
      pause?: unknown;
      test_to?: unknown;
      schedule_at?: unknown;
    };
    // One of the four keys, and no other of them in any form: a body such as
    // { start: true, schedule_at: 5 } must not start a send by mistake.
    const given = [body.start, body.pause, body.test_to, body.schedule_at].filter((v) => v !== undefined).length;
    const valid =
      body.start === true ||
      body.pause === true ||
      typeof body.test_to === "string" ||
      typeof body.schedule_at === "string";
    if (given !== 1 || !valid) {
      return c.json(
        {
          error: "bad_request",
          message: "Send exactly one of: start: true, pause: true, test_to: <address> or schedule_at: <UTC time>.",
        },
        400,
      );
    }
    if (body.pause === true) return c.json(await pauseCampaignRun(c.env, campaign));
    if (typeof body.test_to === "string") {
      const test = await followUp.test(c.env, body.test_to);
      if ("error" in test) return c.json({ error: test.error, message: test.message }, test.status);
      return c.json(test);
    }
    let run: Awaited<ReturnType<typeof campaignRun>>;
    if (typeof body.schedule_at === "string") {
      const startAt = utcTime(body.schedule_at);
      if (startAt === null) {
        return c.json(
          { error: "bad_request", message: "schedule_at must be a UTC time like 2026-11-27T14:00:00Z." },
          400,
        );
      }
      const scheduled = await scheduleCampaignRun(c.env, campaign, startAt);
      if ("error" in scheduled) return c.json({ error: scheduled.error, message: scheduled.message }, scheduled.status);
      run = scheduled.run;
    } else {
      const started = await startCampaignRun(c.env, campaign);
      if ("error" in started) return c.json({ error: started.error, message: started.message }, started.status);
      run = started.run;
    }
    const count = await followUp.run(c.env, { dryRun: true });
    return c.json({ run, owed: "error" in count ? null : count.owed });
  });
}

// ---------------------------------------------------------------------------
// /admin/campaigns/finish-signup — the finish-sign-up email, to the people
// the website's old sign-up page left stuck (engram#781). engram-web lists
// them and sends each email; the worker's cron sends it in batches once it
// is started here, until nobody is left (finish-signup-campaign.ts).
// /admin/campaigns/finish-signup-resend — the same email again, to the
// people the first one went to who are still stuck and have not opened it
// (engram#783).
//
// GET: how many engram-web lists, how many are still owed it, what has been
//   sent, and the run. 502 when engram-web does not answer with the list.
// POST { start: true }: start the run, or start it again after a pause.
//   Refused while mail is not configured or another campaign is running.
// POST { pause: true }: stop after the batch being sent, if any.
// POST { test_to: "hello@getengram.app" }: one test copy, to that address
//   only. Recorded nowhere.
// Any other body is refused.
// ---------------------------------------------------------------------------
for (const campaign of FINISH_SIGNUP_CAMPAIGNS) {
  admin.get(`/campaigns/${campaign}`, async (c) => {
    let count: Awaited<ReturnType<typeof runFinishSignup>>;
    try {
      count = await runFinishSignup(c.env, { campaign, dryRun: true });
    } catch (err) {
      console.error(`[${campaign}] counting failed:`, err);
      return c.json({ error: "list_failed", message: err instanceof Error ? err.message : String(err) }, 502);
    }
    if ("error" in count) return c.json({ error: count.error, message: count.message }, count.status);
    return c.json({
      campaign,
      listed: count.listed,
      owed: count.owed,
      recorded: count.recorded,
      run: await campaignRun(c.env, campaign),
    });
  });

  admin.post(`/campaigns/${campaign}`, async (c) => {
    const parsed: unknown = await c.req.json().catch(() => null);
    const body = (parsed !== null && typeof parsed === "object" ? parsed : {}) as {
      start?: unknown;
      pause?: unknown;
      test_to?: unknown;
    };
    const modes = [body.start === true, body.pause === true, typeof body.test_to === "string"].filter(Boolean).length;
    if (modes !== 1) {
      return c.json(
        { error: "bad_request", message: "Send exactly one of: start: true, pause: true or test_to: <address>." },
        400,
      );
    }
    if (body.pause === true) return c.json(await pauseCampaignRun(c.env, campaign));
    if (typeof body.test_to === "string") {
      const test = await sendFinishSignupTest(c.env, body.test_to);
      if ("error" in test) return c.json({ error: test.error, message: test.message }, test.status);
      return c.json(test);
    }
    const started = await startCampaignRun(c.env, campaign);
    if ("error" in started) return c.json({ error: started.error, message: started.message }, started.status);
    // The count is for the reply only; the run has started either way.
    let owed: number | null = null;
    try {
      const count = await runFinishSignup(c.env, { campaign, dryRun: true });
      if (!("error" in count)) owed = count.owed;
    } catch (err) {
      console.error(`[${campaign}] counting after the start failed:`, err);
    }
    return c.json({ run: started.run, owed });
  });
}

// ---------------------------------------------------------------------------
// /admin/campaigns/black-friday-unpaid, /black-friday-checkout,
// /black-friday-unused and /black-friday-unpaid-late — the Black Friday
// reminders (engram#787, engram#789): to a plan that ended for a failed
// payment, an unfinished checkout, a new account with nothing saved, and a
// plan that ended for a failed payment after the first one's group was
// fixed (black-friday-reminders.ts says who gets each).
//
// They go out from their cutoff until the offer's last day begins, and only
// a test copy is sent from here. Once started, the worker's two-minute cron
// sends each in batches until nobody is left (campaign-runs.ts). Send them
// one at a time, in that order, each once the one before is done, so that
// nobody gets two: start each by hand, or give them start times in that
// order. A run whose time comes while another is running waits for it. Two
// runs due in the same tick start in name order, so keep the times at
// least one tick (two minutes) apart.
//
// GET: who is still owed it, what has been sent, the cutoff, and the run.
//   502 when Stripe or D1 cannot say who is owed it.
// POST { schedule_at: "2026-11-25T14:00:00Z" }: have the run start by
//   itself at that UTC time, or move the time it has. Refused for a time
//   that has passed, is before the cutoff, or is on the offer's last day or
//   after its end, and while the run is running.
// POST { start: true }: start the run, or start it again after a pause.
//   Refused before the cutoff, on the offer's last day or after its end,
//   while mail or Stripe is not configured, or while another campaign is
//   running.
// POST { pause: true }: stop after the batch being sent, if any. Cancels a
//   scheduled start.
// POST { test_to: "hello@getengram.app" }: one test copy, to that address
//   only, at any time while the offer is open. Recorded nowhere.
// Any other body is refused. So is one that has two of these keys, whatever
// the second one holds.
// ---------------------------------------------------------------------------
for (const campaign of ALL_BLACK_FRIDAY_REMINDERS) {
  admin.get(`/campaigns/${campaign}`, async (c) => {
    let count: Awaited<ReturnType<typeof runBlackFridayReminder>>;
    try {
      count = await runBlackFridayReminder(c.env, { campaign, dryRun: true });
    } catch (err) {
      console.error(`[${campaign}] counting failed:`, err);
      return c.json({ error: "list_failed", message: err instanceof Error ? err.message : String(err) }, 502);
    }
    if ("error" in count) return c.json({ error: count.error, message: count.message }, count.status);
    return c.json({
      campaign,
      owed: count.owed,
      cutoff: new Date(reminderCutoffMs(campaign)).toISOString(),
      recorded: count.recorded,
      run: await campaignRun(c.env, campaign),
    });
  });

  admin.post(`/campaigns/${campaign}`, async (c) => {
    const parsed: unknown = await c.req.json().catch(() => null);
    const body = (parsed !== null && typeof parsed === "object" ? parsed : {}) as {
      start?: unknown;
      pause?: unknown;
      test_to?: unknown;
      schedule_at?: unknown;
    };
    // One of the four keys, and no other of them in any form: a body such
    // as { test_to: "…", start: 1 } must not start a send by mistake.
    const given = [body.start, body.pause, body.test_to, body.schedule_at].filter((v) => v !== undefined).length;
    const valid =
      body.start === true ||
      body.pause === true ||
      typeof body.test_to === "string" ||
      typeof body.schedule_at === "string";
    if (given !== 1 || !valid) {
      return c.json(
        {
          error: "bad_request",
          message: "Send exactly one of: start: true, pause: true, test_to: <address> or schedule_at: <UTC time>.",
        },
        400,
      );
    }
    if (body.pause === true) return c.json(await pauseCampaignRun(c.env, campaign));
    if (typeof body.test_to === "string") {
      const test = await sendBlackFridayReminderTest(c.env, campaign, body.test_to);
      if ("error" in test) return c.json({ error: test.error, message: test.message }, test.status);
      return c.json(test);
    }
    let run: Awaited<ReturnType<typeof campaignRun>>;
    if (typeof body.schedule_at === "string") {
      const startAt = utcTime(body.schedule_at);
      if (startAt === null) {
        return c.json(
          { error: "bad_request", message: "schedule_at must be a UTC time like 2026-11-25T14:00:00Z." },
          400,
        );
      }
      const scheduled = await scheduleCampaignRun(c.env, campaign, startAt);
      if ("error" in scheduled) return c.json({ error: scheduled.error, message: scheduled.message }, scheduled.status);
      run = scheduled.run;
    } else {
      const started = await startCampaignRun(c.env, campaign);
      if ("error" in started) return c.json({ error: started.error, message: started.message }, started.status);
      run = started.run;
    }
    // The count is for the reply only; the run is started or scheduled either way.
    let owed: number | null = null;
    try {
      const count = await runBlackFridayReminder(c.env, { campaign, dryRun: true });
      if (!("error" in count)) owed = count.owed;
    } catch (err) {
      console.error(`[${campaign}] counting after the start failed:`, err);
    }
    return c.json({ run, owed });
  });
}

admin.post("/stripe/ensure-student-price", async (c) => {
  const secretKey = c.env.STRIPE_SECRET_KEY;
  if (!secretKey) return c.json({ error: "stripe_not_configured" }, 500);

  try {
    const existing = await findPriceByLookupKey(secretKey, STUDENT_LOOKUP_KEY);
    if (existing) {
      const updated = await reconcileProduct(secretKey, existing.product, STUDENT_PRODUCT);
      return c.json({
        created: false,
        price_id: existing.id,
        unit_amount: existing.unit_amount,
        currency: existing.currency,
        interval: existing.recurring?.interval ?? null,
        livemode: existing.livemode,
        product_updated: updated,
        configured: c.env.STRIPE_PRICE_ID_STUDENT === existing.id,
      });
    }
    const price = await createRecurringPrice(secretKey, {
      productName: STUDENT_PRODUCT.name,
      productDescription: STUDENT_PRODUCT.description,
      tier: "student",
      unitAmount: STUDENT_UNIT_AMOUNT,
      lookupKey: STUDENT_LOOKUP_KEY,
      nickname: "Student monthly",
    });
    return c.json({
      created: true,
      price_id: price.id,
      unit_amount: price.unit_amount,
      currency: price.currency,
      interval: price.recurring?.interval ?? null,
      livemode: price.livemode,
      configured: false,
      next_step: "wrangler secret put STRIPE_PRICE_ID_STUDENT",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A restricted key without product_write lands here; the message names
    // the missing permission, which is the whole diagnostic value.
    console.error(`[admin] ensure-student-price failed: ${message}`);
    return c.json({ error: "stripe_error", message }, 502);
  }
});

// ---------------------------------------------------------------------------
// POST /admin/hygiene/run — run the nightly D1 hygiene jobs on demand.
//
// Same idea as /admin/run-purge. It exists because these jobs are otherwise
// unobservable: they write no audit rows, and the only evidence that they had
// silently never executed was that OAuth tokens which expired months earlier
// were still in the table. Returning the row counts makes "did hygiene run,
// and did it reclaim anything?" a question with an answer.
//
// Both jobs are internally bounded and resumable, so calling this repeatedly
// is safe — it drains a backlog in fixed bites rather than one huge delete.
// ---------------------------------------------------------------------------
admin.post("/hygiene/run", async (c) => {
  const started = Date.now();
  const result: Record<string, number | string> = {};
  try {
    result.oauth_tokens_pruned = await pruneExpiredOAuthTokens(c.env);
  } catch (err) {
    result.oauth_tokens_error = err instanceof Error ? err.message : String(err);
  }
  try {
    result.audit_rows_removed = await enforceAuditRetention(c.env);
  } catch (err) {
    result.audit_error = err instanceof Error ? err.message : String(err);
  }
  result.took_ms = Date.now() - started;
  return c.json(result);
});

// POST /admin/daily-report/send — manually trigger the daily ops email
// (same path the 13:00 UTC cron takes). Useful for testing delivery.
// One attempt and no failure email: the cron's retries wait minutes, longer
// than an HTTP request should hang, and the caller reads the error here.
admin.post("/daily-report/send", async (c) => {
  try {
    await sendDailyReport(c.env, { delays: [0], notifyOnFailure: false });
  } catch (err) {
    return c.json({ sent: false, error: err instanceof Error ? err.message : String(err) }, 502);
  }
  return c.json({ sent: true });
});

// ---------------------------------------------------------------------------
// POST /admin/nudges/run?type=maxout|activation|recall|import — fire a
// lifecycle nudge on demand instead of waiting for the 03:00 UTC cron.
// Runs the same function the cron runs, so the per-org "already nudged" stamp
// is applied exactly as usual — a manual run can't cause a duplicate send
// later. Useful when someone hits the storage cap hours after the daily pass.
//
// The runners are imported statically on purpose. A dynamic import made esbuild
// wrap everything the cron modules reach (zod included) in a lazy initialiser,
// which broke the production upload in #528. See no-dynamic-import.test.ts.
// ---------------------------------------------------------------------------
admin.post("/nudges/run", async (c) => {
  const type = c.req.query("type") ?? "maxout";
  const runners: Record<string, (env: Env) => Promise<number>> = {
    maxout: sendMaxoutNudges,
    activation: sendActivationNudges,
    recall: sendRecallNudges,
    import: sendImportNudges,
  };
  const run = runners[type];
  if (!run) {
    return c.json({ error: "unknown_type", allowed: Object.keys(runners) }, 400);
  }
  try {
    const sent = await run(c.env);
    return c.json({ type, sent });
  } catch (err) {
    return c.json(
      { type, error: "run_failed", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// Email observability (migration 0029): engram-web's sendEmail() records
// every transactional send here; the public /email/open pixel stamps opens.
// ---------------------------------------------------------------------------

// POST /admin/email-log — record a sent email { id, recipient, type, org_id?,
// sent_at? }. sent_at (ISO "YYYY-MM-DD HH:MM:SS") is for backfilling history
// from the Hostinger Sent folder; live sends omit it and default to now.
admin.post("/email-log", async (c) => {
  const body = await c.req
    .json<{
      id?: string;
      recipient?: string;
      type?: string;
      org_id?: string;
      sent_at?: string;
    }>()
    .catch(() => ({}) as Record<string, never>);
  if (!body.id || !body.recipient || !body.type) {
    return c.json({ error: "id, recipient, and type are required" }, 400);
  }
  const sentAt =
    body.sent_at && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(body.sent_at)
      ? body.sent_at.replace("T", " ")
      : null;
  await c.env.DB.prepare(
    "INSERT OR IGNORE INTO email_log (id, org_id, recipient, type, sent_at) VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))",
  )
    .bind(body.id, body.org_id ?? null, body.recipient, body.type, sentAt)
    .run();
  return c.json({ logged: true });
});

// DELETE /admin/email-log?type= — remove rows of a given type (test cleanup)
admin.delete("/email-log", async (c) => {
  const type = c.req.query("type") ?? "";
  if (!type) return c.json({ error: "type query param required" }, 400);
  const res = await c.env.DB.prepare("DELETE FROM email_log WHERE type = ?")
    .bind(type)
    .run();
  // This wipes send/observability history — surface the operator action so
  // the wipe isn't invisible. Not an audit_log row: that table is org-scoped
  // (organization_id NOT NULL + FK), and this action isn't tied to a real org,
  // so a synthetic org id would just fail the FK silently. A console line is
  // the honest place for an operator-level, org-agnostic action.
  console.warn(`[admin] email_log wiped: type=${type} deleted=${res.meta.changes ?? 0}`);
  return c.json({ deleted: res.meta.changes ?? 0 });
});

// GET /admin/email-log — by-type stats + recent sends for the admin dashboard
admin.get("/email-log", async (c) => {
  const days = Math.min(Number(c.req.query("days") || "30"), 365);
  const [byType, recent, unsub, unsubCount] = await Promise.all([
    c.env.DB.prepare(
      `SELECT type,
              COUNT(*) as sent,
              SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END) as opened,
              SUM(CASE WHEN unsubscribed_at IS NOT NULL THEN 1 ELSE 0 END) as unsubscribed,
              MAX(sent_at) as last_sent
       FROM email_log
       WHERE sent_at >= datetime('now', '-' || ? || ' days')
       GROUP BY type ORDER BY sent DESC`,
    )
      .bind(days)
      .all<{
        type: string;
        sent: number;
        opened: number;
        unsubscribed: number;
        last_sent: string;
      }>(),
    c.env.DB.prepare(
      `SELECT id, org_id, recipient, type, sent_at, opened_at
       FROM email_log ORDER BY sent_at DESC LIMIT 50`,
    ).all<{
      id: string;
      org_id: string | null;
      recipient: string;
      type: string;
      sent_at: string;
      opened_at: string | null;
    }>(),
    // Who opted out of lifecycle email, newest first. digest_opt_out_at is
    // null for opt-outs that predate migration 0031 — they sort last.
    c.env.DB.prepare(
      `SELECT name, email, digest_opt_out_at
       FROM organizations WHERE digest_opt_out = 1
       ORDER BY digest_opt_out_at IS NULL, digest_opt_out_at DESC LIMIT 20`,
    ).all<{ name: string; email: string | null; digest_opt_out_at: string | null }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) as n FROM organizations WHERE digest_opt_out = 1",
    ).first<{ n: number }>(),
  ]);
  return c.json({
    days,
    by_type: byType.results ?? [],
    recent: recent.results ?? [],
    unsubscribed_orgs: unsubCount?.n ?? 0,
    recent_unsubscribes: unsub.results ?? [],
  });
});

// GET /admin/unsubscribe-link?org=<org id> — the org's signed unsubscribe
// link (engram#735), for a lifecycle email sent outside the crons, such as a
// one-off notice through engram-web's email routes. The crons' own links come
// from the same code. Without this, the only way to make one is to sign it by
// hand with ADMIN_SECRET, and after the engram#456 rollout that link answers
// "Invalid link." once ADMIN_SECRET is rotated. The signing key stays here.
//
// A deleted org gets no link: it gets no lifecycle email. `opted_out` says
// the org already unsubscribed, so it gets none of these emails either.
// The link opts the org out with no login, so no cache keeps a copy.
admin.get("/unsubscribe-link", async (c) => {
  c.header("Cache-Control", "no-store");
  const orgId = c.req.query("org");
  if (!orgId) return c.json({ error: "missing_org", message: "Pass ?org=<org id>." }, 400);
  const org = await c.env.DB.prepare(
    "SELECT digest_opt_out, deleted_at FROM organizations WHERE id = ?",
  )
    .bind(orgId)
    .first<{ digest_opt_out: number; deleted_at: string | null }>();
  if (!org) return c.json({ error: "not_found", message: "No such organization." }, 404);
  if (org.deleted_at !== null) {
    return c.json({ error: "deleted", message: "This organization is deleted, so it gets no lifecycle email." }, 404);
  }
  const url = await unsubscribeUrl(c.env, orgId);
  if (url === null) {
    return c.json({ error: "no_signing_key", message: "No key to sign unsubscribe links is set." }, 503);
  }
  return c.json({ org_id: orgId, url, opted_out: org.digest_opt_out === 1 });
});

// GET /admin/stripe-customer/:customerId — read-only Stripe peek for
// billing forensics (subscriptions incl. trial/pause state, recent
// invoices, whether a card is on file). The Stripe key lives only in the
// worker, so the dashboard/CLI can't query Stripe directly; this is the
// admin's window. Never mutates.
admin.get("/stripe-customer/:customerId", async (c) => {
  const key = c.env.STRIPE_SECRET_KEY;
  if (!key) return c.json({ error: "stripe_not_configured" }, 500);
  const cust = c.req.param("customerId");
  const H = { Authorization: `Bearer ${key}` };
  const [subsRes, invRes, pmRes] = await Promise.all([
    fetch(`https://api.stripe.com/v1/subscriptions?customer=${cust}&status=all&limit=10`, { headers: H }),
    fetch(`https://api.stripe.com/v1/invoices?customer=${cust}&limit=10`, { headers: H }),
    fetch(`https://api.stripe.com/v1/payment_methods?customer=${cust}&type=card&limit=5`, { headers: H }),
  ]);
  const subs = (await subsRes.json()) as { data?: Array<Record<string, unknown>> };
  const invoices = (await invRes.json()) as { data?: Array<Record<string, unknown>> };
  const pms = (await pmRes.json()) as { data?: Array<Record<string, unknown>> };
  return c.json({
    subscriptions: (subs.data ?? []).map((s) => ({
      id: s.id,
      status: s.status,
      cancel_at_period_end: s.cancel_at_period_end,
      trial_start: s.trial_start,
      trial_end: s.trial_end,
      pause_collection: s.pause_collection ?? null,
      canceled_at: s.canceled_at ?? null,
      cancellation_details: s.cancellation_details ?? null,
      current_period_end: s.current_period_end,
      items: ((s.items as { data?: Array<{ price?: { unit_amount?: number; recurring?: { interval?: string } } }> })?.data ?? []).map(
        (i) => ({ unit_amount: i.price?.unit_amount, interval: i.price?.recurring?.interval }),
      ),
    })),
    invoices: (invoices.data ?? []).map((i) => ({
      id: i.id,
      status: i.status,
      amount_due: i.amount_due,
      amount_paid: i.amount_paid,
      created: i.created,
    })),
    cards_on_file: (pms.data ?? []).length,
  });
});

/** The part of a "call this next" hint that keeps an operator on the database they named. */
const sameDatabase = (db: string | undefined) => (db ? `&db=${encodeURIComponent(db)}` : "");

// POST /admin/reclaim-space?scope=logs|fts — EMERGENCY: free D1 space at the
// 10 GB cap WITHOUT deleting any user data. scope=logs clears audit_log +
// old email_log (pure observability). scope=fts additionally empties the
// chunks_fts keyword index (derived from conversation_chunks; search falls
// back to semantic/vector until rebuilt). Never touches messages,
// conversations, orgs, chunks, or the vault. DELETEs free pages that new
// writes reuse, so this restores writes even when the DB is at max size.
// GET /admin/content-sizing — Phase 0 of the R2 migration: estimate how many
// bytes each big column really occupies in D1, WITHOUT scanning all 3.4M rows
// (a full SUM would read ~all content pages and blow D1's query budget). We
// sample head+tail of each table for average byte size, then multiply by the
// exact row counts (message count comes from the denormalized
// conversations.message_count, like /metrics). LENGTH(CAST(x AS BLOB)) gives
// true UTF-8 byte length (content is base64-of-gzip in a TEXT column).
// Read-only; changes nothing.
admin.get("/content-sizing", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const SAMPLE = 10000;
  const sampleAvg = async (
    table: string,
    col: string,
    order: "ASC" | "DESC",
  ) => {
    const row = await db.prepare(
      `SELECT AVG(LENGTH(CAST(${col} AS BLOB))) AS avg_bytes,
              COUNT(*) AS n
       FROM (SELECT ${col} FROM ${table} ORDER BY rowid ${order} LIMIT ?)`,
    )
      .bind(SAMPLE)
      .first<{ avg_bytes: number | null; n: number }>();
    return { avg: row?.avg_bytes ?? 0, n: row?.n ?? 0 };
  };

  // Exact counts (both cheap: denormalized sum + a COUNT that /metrics already runs).
  const msgCount =
    (
      await db.prepare(
        "SELECT COALESCE(SUM(message_count),0) AS n FROM conversations",
      ).first<{ n: number }>()
    )?.n ?? 0;
  const chunkCount =
    (
      await db.prepare(
        "SELECT COUNT(*) AS n FROM conversation_chunks",
      ).first<{ n: number }>()
    )?.n ?? 0;

  // messages.content — head + tail average, blended.
  const cHead = await sampleAvg("messages", "content", "ASC");
  const cTail = await sampleAvg("messages", "content", "DESC");
  const mHead = await sampleAvg("messages", "metadata", "ASC");
  const mTail = await sampleAvg("messages", "metadata", "DESC");
  // conversation_chunks.chunk_text + summary.
  const ctHead = await sampleAvg("conversation_chunks", "chunk_text", "ASC");
  const ctTail = await sampleAvg("conversation_chunks", "chunk_text", "DESC");
  const sHead = await sampleAvg("conversation_chunks", "chunk_summary", "ASC");
  const sTail = await sampleAvg("conversation_chunks", "chunk_summary", "DESC");
  // gzip adoption in the tail (recent writes).
  const gz = await db.prepare(
    `SELECT SUM(CASE WHEN content_encoding='gzip+base64' THEN 1 ELSE 0 END) AS gz,
            COUNT(*) AS n
     FROM (SELECT content_encoding FROM messages ORDER BY rowid DESC LIMIT ?)`,
  )
    .bind(SAMPLE)
    .first<{ gz: number; n: number }>();

  const blend = (a: { avg: number }, b: { avg: number }) => (a.avg + b.avg) / 2;
  const contentAvg = blend(cHead, cTail);
  const metaAvg = blend(mHead, mTail);
  const chunkAvg = blend(ctHead, ctTail);
  const summaryAvg = blend(sHead, sTail);
  const GB = 1024 * 1024 * 1024;

  // FTS5 index bulk lives in the chunks_fts_data shadow table (segment blobs).
  // This is the redundant third copy of the text + the inverted index.
  let ftsDataBytes = 0;
  try {
    const f = await db.prepare(
      "SELECT SUM(LENGTH(CAST(block AS BLOB))) AS bytes FROM chunks_fts_data",
    ).first<{ bytes: number | null }>();
    ftsDataBytes = f?.bytes ?? 0;
  } catch (e) {
    ftsDataBytes = -1;
  }
  const GB2 = 1024 * 1024 * 1024;

  return c.json({
    sample_size_per_end: SAMPLE,
    chunks_fts_est_gb: ftsDataBytes < 0 ? "error" : +(ftsDataBytes / GB2).toFixed(2),
    messages: {
      count: msgCount,
      content_avg_bytes_head: Math.round(cHead.avg),
      content_avg_bytes_tail: Math.round(cTail.avg),
      content_est_gb: +((contentAvg * msgCount) / GB).toFixed(2),
      metadata_est_gb: +((metaAvg * msgCount) / GB).toFixed(2),
      tail_gzip_pct: gz && gz.n ? Math.round((100 * (gz.gz ?? 0)) / gz.n) : 0,
    },
    conversation_chunks: {
      count: chunkCount,
      chunk_text_avg_bytes_head: Math.round(ctHead.avg),
      chunk_text_avg_bytes_tail: Math.round(ctTail.avg),
      chunk_text_est_gb: +((chunkAvg * chunkCount) / GB).toFixed(2),
      summary_est_gb: +((summaryAvg * chunkCount) / GB).toFixed(2),
    },
  });
});

// GET /admin/content-sizing-v2 — stratified re-measure. The head/tail sample
// in v1 missed the imported-history rowid range, so this samples evenly across
// the WHOLE rowid span (default 16 buckets x 2000 rows) for an unbiased avg,
// and directly measures the FTS shadow tables: chunks_fts_content.c0 (the
// stored copy of chunk_text) and chunks_fts_data.block (the inverted index).
// Read-only.
admin.get("/content-sizing-v2", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const buckets = Math.min(40, Math.max(4, parseInt(c.req.query("buckets") ?? "16", 10)));
  const per = Math.min(5000, Math.max(500, parseInt(c.req.query("per") ?? "2000", 10)));
  const GB = 1024 * 1024 * 1024;

  const stratifiedAvg = async (table: string, col: string) => {
    const mm = await db.prepare(
      `SELECT MIN(rowid) AS mn, MAX(rowid) AS mx FROM ${table}`,
    ).first<{ mn: number | null; mx: number | null }>();
    const mn = mm?.mn ?? 0;
    const mx = mm?.mx ?? 0;
    if (mx <= mn) return 0;
    let weighted = 0;
    let total = 0;
    for (let k = 0; k < buckets; k++) {
      const off = mn + Math.floor((k * (mx - mn)) / buckets);
      const r = await db.prepare(
        `SELECT AVG(LENGTH(CAST(${col} AS BLOB))) AS a, COUNT(*) AS n
         FROM (SELECT ${col} FROM ${table} WHERE rowid >= ? LIMIT ?)`,
      )
        .bind(off, per)
        .first<{ a: number | null; n: number }>();
      if (r?.a != null && r.n > 0) {
        weighted += r.a * r.n;
        total += r.n;
      }
    }
    return total ? weighted / total : 0;
  };

  const sumBytes = async (table: string, col: string) => {
    try {
      const r = await db.prepare(
        `SELECT SUM(LENGTH(CAST(${col} AS BLOB))) AS b FROM ${table}`,
      ).first<{ b: number | null }>();
      return r?.b ?? 0;
    } catch {
      return -1;
    }
  };

  const msgCount =
    (
      await db.prepare(
        "SELECT COALESCE(SUM(message_count),0) AS n FROM conversations",
      ).first<{ n: number }>()
    )?.n ?? 0;
  const chunkCount =
    (
      await db.prepare(
        "SELECT COUNT(*) AS n FROM conversation_chunks",
      ).first<{ n: number }>()
    )?.n ?? 0;

  const contentAvg = await stratifiedAvg("messages", "content");
  const chunkAvg = await stratifiedAvg("conversation_chunks", "chunk_text");
  const ftsContentCopy = await sumBytes("chunks_fts_content", "c0");
  const ftsIndexData = await sumBytes("chunks_fts_data", "block");

  const gb = (n: number) => (n < 0 ? "n/a" : +(n / GB).toFixed(2));

  return c.json({
    buckets,
    per,
    counts: { messages: msgCount, chunks: chunkCount },
    avg_bytes: {
      messages_content: Math.round(contentAvg),
      chunk_text: Math.round(chunkAvg),
    },
    est_gb: {
      messages_content: gb(contentAvg * msgCount),
      chunk_text: gb(chunkAvg * chunkCount),
      fts_content_copy: gb(ftsContentCopy),
      fts_index_data: gb(ftsIndexData),
    },
  });
});

// GET /admin/search-coverage — how much stored verbatim is actually
// searchable. Indexing (chunk+embed) is best-effort with no backfill, so
// messages whose append hit an embedding rate-limit are stored but never
// indexed. This measures: (a) conversations with ZERO chunks, and (b) the
// partial gap — messages whose sequence falls beyond the last chunk's
// end_sequence in conversations that were only partly indexed. Read-only.
admin.get("/search-coverage", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const totals = await db.prepare(
    "SELECT COUNT(*) AS convs, COALESCE(SUM(message_count),0) AS msgs FROM conversations WHERE message_count > 0",
  ).first<{ convs: number; msgs: number }>();

  // Per-conversation chunk coverage (max end_sequence reached, chunk count).
  const cov = await db.prepare(
    `SELECT
        COALESCE(SUM(c.message_count), 0) AS total_msgs,
        COALESCE(SUM(CASE WHEN g.max_end IS NULL THEN c.message_count ELSE 0 END), 0) AS msgs_zero_chunks,
        COALESCE(SUM(CASE WHEN g.max_end IS NOT NULL AND (c.message_count - 1) > g.max_end
                          THEN (c.message_count - 1 - g.max_end) ELSE 0 END), 0) AS msgs_beyond_last_chunk,
        COALESCE(SUM(CASE WHEN g.max_end IS NULL THEN 1 ELSE 0 END), 0) AS convs_zero_chunks
     FROM conversations c
     LEFT JOIN (
        SELECT conversation_id, MAX(end_sequence) AS max_end, COUNT(*) AS n
        FROM conversation_chunks GROUP BY conversation_id
     ) g ON g.conversation_id = c.id
     WHERE c.message_count > 0`,
  ).first<{ total_msgs: number; msgs_zero_chunks: number; msgs_beyond_last_chunk: number; convs_zero_chunks: number }>();

  const total = cov?.total_msgs ?? 0;
  const zero = cov?.msgs_zero_chunks ?? 0;
  const beyond = cov?.msgs_beyond_last_chunk ?? 0;
  const unsearchable = zero + beyond;
  const searchable = Math.max(0, total - unsearchable);

  return c.json({
    conversations_total: totals?.convs ?? 0,
    conversations_zero_chunks: cov?.convs_zero_chunks ?? 0,
    messages_total: total,
    unsearchable: {
      in_zero_chunk_convs: zero,
      beyond_last_chunk_in_partial_convs: beyond,
      total: unsearchable,
    },
    messages_searchable_est: searchable,
    pct_searchable: total ? +((100 * searchable) / total).toFixed(1) : 0,
    pct_unsearchable: total ? +((100 * unsearchable) / total).toFixed(1) : 0,
  });
});

// GET /admin/search-coverage-v2 — TRUE per-message coverage. Samples messages
// evenly across the whole table and checks whether each one's sequence actually
// falls inside a chunk range in its conversation (catches interior gaps the
// max-end metric misses). Read-only.
admin.get("/search-coverage-v2", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const buckets = Math.min(24, Math.max(4, parseInt(c.req.query("buckets") ?? "12", 10)));
  const per = Math.min(3000, Math.max(500, parseInt(c.req.query("per") ?? "1500", 10)));
  const mm = await db.prepare(
    "SELECT MIN(rowid) AS mn, MAX(rowid) AS mx FROM messages",
  ).first<{ mn: number | null; mx: number | null }>();
  const mn = mm?.mn ?? 0;
  const mx = mm?.mx ?? 0;
  let sampled = 0;
  let covered = 0;
  for (let k = 0; k < buckets && mx > mn; k++) {
    const off = mn + Math.floor((k * (mx - mn)) / buckets);
    const r = await db.prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(CASE WHEN EXISTS(
                 SELECT 1 FROM conversation_chunks cc
                 WHERE cc.conversation_id = m.conversation_id
                   AND cc.start_sequence <= m.sequence
                   AND cc.end_sequence   >= m.sequence
              ) THEN 1 ELSE 0 END), 0) AS cov
       FROM (SELECT conversation_id, sequence FROM messages WHERE rowid >= ? LIMIT ?) m`,
    )
      .bind(off, per)
      .first<{ n: number; cov: number }>();
    sampled += r?.n ?? 0;
    covered += r?.cov ?? 0;
  }
  const pct = sampled ? +((100 * covered) / sampled).toFixed(1) : 0;
  return c.json({
    sampled_messages: sampled,
    covered_messages: covered,
    pct_searchable_true: pct,
    pct_unsearchable_true: sampled ? +(100 - pct).toFixed(1) : 0,
  });
});

// POST /admin/backfill-content-to-r2?after=<rowid>&batch=150 — move legacy
// inline message content out of D1 into R2 (the permanent fix for the 10GB
// cap). Per row: PUT the existing stored bytes to R2, read them back and
// compare, and ONLY THEN shrink the D1 row (content=\'\', content_encoding=
// \'r2:<orig>\'). Verify-before-swap => content is never lost. Resumable via
// the rowid cursor; idempotent (only touches non-r2 rows). Each shrinking
// UPDATE frees D1 pages, so running this also un-wedges a full database.
// ---------------------------------------------------------------------------
// POST /admin/backfill-fts?batch=500&after=<rowid> — populate the contentless
// chunks_fts_v2 index (migration 0035) from conversation_chunks, and stamp
// each chunk's fts_rowid so search can join back to it.
//
// Cursor-paged over conversation_chunks.rowid, idempotent (re-running a batch
// overwrites the same FTS rowids), and safe to run while the old chunks_fts
// still exists — nothing reads v2 until the deploy that switches the queries.
// ---------------------------------------------------------------------------
admin.post("/backfill-fts", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const batch = Math.min(1000, Math.max(1, parseInt(c.req.query("batch") ?? "500", 10)));
  const after = parseInt(c.req.query("after") ?? "0", 10);

  const rows = await db.prepare(
    `SELECT rowid AS rid, id, conversation_id, organization_id, chunk_text, chunk_encoding
       FROM conversation_chunks
      WHERE rowid > ? AND fts_rowid IS NULL
      ORDER BY rowid LIMIT ?`,
  )
    .bind(after, batch)
    .all<{
      rid: number;
      id: string;
      conversation_id: string;
      organization_id: string;
      chunk_text: string;
      chunk_encoding: string | null;
    }>();

  const list = rows.results ?? [];
  if (list.length === 0) {
    return c.json({ done: true, indexed: 0, next_after: after });
  }

  // The text is in the column, or only in R2 once moved (engram#384). A row
  // whose copy cannot be read is left unstamped (fts_rowid stays NULL), so
  // a later run picks it up instead of indexing it as empty.
  const texts = await loadChunkTexts(c.env, list);
  const ready = list.filter((r) => texts.has(r.id));
  const unavailable = list.length - ready.length;

  const stmts = ready.flatMap((r) => {
    const rid = ftsRowid(r.id);
    return [
      // Clear any prior entry first: a re-run must overwrite, not duplicate
      // the terms for this chunk.
      db.prepare("DELETE FROM chunks_fts_v2 WHERE rowid = ?").bind(rid),
      db.prepare(
        "INSERT INTO chunks_fts_v2(rowid, chunk_text, org) VALUES (?, ?, ?)",
      ).bind(rid, texts.get(r.id) as string, orgFtsToken(r.organization_id)),
      // Stamped LAST in the batch so a partial failure leaves fts_rowid NULL
      // and the row is simply picked up again on the next run.
      db.prepare("UPDATE conversation_chunks SET fts_rowid = ? WHERE id = ?").bind(
        rid,
        r.id,
      ),
    ];
  });

  if (stmts.length > 0) await db.batch(stmts);

  const nextAfter = list[list.length - 1].rid;
  return c.json({
    done: false,
    indexed: ready.length,
    unavailable,
    next_after: nextAfter,
    hint: `POST /admin/backfill-fts?batch=${batch}&after=${nextAfter}${sameDatabase(c.req.query("db"))}`,
  });
});

admin.post("/backfill-content-to-r2", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const binding = c.req.query("db") || "DB";
  if (!databaseNamed(c.env, binding)) return c.json({ error: "unknown or unbound database" }, 400);
  const batch = Math.min(800, Math.max(1, parseInt(c.req.query("batch") ?? "400", 10)));
  const after = parseInt(c.req.query("after") ?? "0", 10);
  const r = await drainBatch(c.env, after, batch, binding);
  return c.json({
    batch,
    after,
    processed: r.processed,
    elsewhere: r.elsewhere,
    verified_and_swapped: r.swapped,
    put_failed: r.putFailed,
    next_after: r.nextAfter,
    done: r.done,
  });
});

// ---------------------------------------------------------------------------
// POST /admin/content-integrity?org=<org_id>[&conversation=<conv_id>]
//      [&after=<rowid>][&batch=500][&repair=1]
//
// Find R2-backed messages whose object is gone (engram#541) and, with
// repair=1, rebuild them from the search index. Report-only by default.
// Cursor-paged on message rowid, at most `batch` rows read per call
// (engram#561) — follow `hint` until `done`. The response carries ids and
// counts only, never message text.
// ---------------------------------------------------------------------------
admin.post("/content-integrity", async (c) => {
  const organizationId = c.req.query("org");
  if (!organizationId) return c.json({ error: "org is required" }, 400);
  const batchRaw = c.req.query("batch");
  const batch = batchRaw === undefined ? SCAN_BATCH_DEFAULT : Number(batchRaw);
  if (!Number.isInteger(batch) || batch < 1 || batch > SCAN_BATCH_MAX) {
    return c.json({ error: `batch must be an integer between 1 and ${SCAN_BATCH_MAX}` }, 400);
  }
  // The cursor is a rowid from `next_after`. A message id (the cursor before
  // engram#561) or anything else is refused rather than read as "start over".
  const afterRaw = c.req.query("after");
  let after: number | null = null;
  if (afterRaw !== undefined && afterRaw !== "") {
    after = /^\d{1,16}$/.test(afterRaw) ? Number(afterRaw) : NaN;
    if (!Number.isSafeInteger(after)) {
      return c.json({ error: "after must be the next_after of a previous call (a message rowid)" }, 400);
    }
  }
  const conversationId = c.req.query("conversation") || undefined;
  const repairRaw = c.req.query("repair");
  const repair = repairRaw === "1" || repairRaw === "true";

  const result = await scanContentIntegrity(c.env, {
    organizationId,
    conversationId,
    after,
    batch,
    repair,
  });

  const next = new URLSearchParams({ org: organizationId });
  if (conversationId) next.set("conversation", conversationId);
  if (result.next_after !== null) next.set("after", String(result.next_after));
  next.set("batch", String(batch));
  if (repair) next.set("repair", "1");
  return c.json({
    ...result,
    ...(result.done ? {} : { hint: `POST /admin/content-integrity?${next.toString()}` }),
  });
});

// POST /admin/reindex-kept?org=…[&conversation=…][&after=…][&apply=1] —
// reindexes held back to keep a missing body's words (engram#575), from
// reindex_kept. Report-only by default: says, per conversation, whether the
// windows can be reindexed now ("ready"), whether the missing bodies line
// up with exactly one reading of the kept chunks ("restorable"), or why
// not ("needs_decision"). With apply=1 it writes those bodies back
// (create-only), reindexes, and resolves the records. Unmetered.
admin.post("/reindex-kept", async (c) => {
  const organizationId = c.req.query("org");
  if (!organizationId) return c.json({ error: "org is required" }, 400);
  const conversationId = c.req.query("conversation") || undefined;
  const after = c.req.query("after") || undefined;
  const applyRaw = c.req.query("apply");
  const apply = applyRaw === "1" || applyRaw === "true";

  const result = await runReindexKept(c.env, { organizationId, conversationId, after, apply });

  const next = new URLSearchParams({ org: organizationId });
  if (conversationId) next.set("conversation", conversationId);
  if (result.next_after !== null) next.set("after", result.next_after);
  if (apply) next.set("apply", "1");
  return c.json({
    apply,
    ...result,
    ...(result.next_after === null ? {} : { hint: `POST /admin/reindex-kept?${next.toString()}` }),
  });
});

// POST /admin/backfill-drain?after=0 — self-continuing drain. Processes one
// backfill batch, then (via waitUntil) fetches itself with the next cursor,
// chaining on Cloudflare until done — no external driver needed. Retries the
// same cursor on a transient error; a decrementing hop cap prevents runaways.
admin.post("/backfill-drain", async (c) => {
  const after = parseInt(c.req.query("after") ?? "0", 10);
  const hops = parseInt(c.req.query("hops") ?? "20000", 10);
  const batch = Math.min(200, Math.max(20, parseInt(c.req.query("batch") ?? "120", 10)));
  const origin = new URL(c.req.url).origin;
  const auth = c.req.header("Authorization") ?? "";
  const hdr = { Authorization: auth, "User-Agent": "engram-drain/1.0" };

  let j: Record<string, unknown> = {};
  let nextAfter = after;
  let stop = false;
  try {
    const r = await fetch(
      `${origin}/admin/backfill-content-to-r2?after=${after}&batch=${batch}`,
      { method: "POST", headers: hdr },
    );
    j = (await r.json()) as Record<string, unknown>;
    if (j.done === true || (j.processed as number ?? 0) === 0) stop = true;
    else nextAfter = j.next_after as number;
  } catch (e) {
    j = { error: e instanceof Error ? e.message : String(e) };
    nextAfter = after; // retry same cursor on transient error
  }

  const more = !stop && hops > 1;
  if (more) {
    c.executionCtx.waitUntil(
      fetch(`${origin}/admin/backfill-drain?after=${nextAfter}&hops=${hops - 1}&batch=${batch}`, {
        method: "POST",
        headers: hdr,
      }),
    );
  }
  return c.json({ chaining: more, hops_left: hops - 1, ...j });
});

// Drain fleet control — POST /admin/drain-do/start|stop, GET /admin/drain-do/status.
// 10 DrainerDO instances, each draining its own rowid window via alarms
// (true parallel, fully serverless). Idempotent with everything else. Walks
// the main database only: the drain finished before any shard existed, and
// an organization moved into one takes its already-drained rows with it.
// For a shard, use /admin/backfill-content-to-r2?db= (engram#394).
const DRAIN_FLEET = 10;
const DRAIN_SPAN = 4_000_000;
admin.post("/drain-do/start", async (c) => {
  const step = Math.floor(DRAIN_SPAN / DRAIN_FLEET);
  const results = await Promise.all(
    Array.from({ length: DRAIN_FLEET }, (_, i) => {
      const stub = c.env.DRAINER.get(c.env.DRAINER.idFromName(`drainer-${i}`));
      return stub
        .fetch("https://do/start", {
          method: "POST",
          body: JSON.stringify({ start: i * step, end: (i + 1) * step }),
        })
        .then((r) => r.json());
    }),
  );
  return c.json({ fleet: DRAIN_FLEET, results });
});
admin.post("/drain-do/stop", async (c) => {
  const results = await Promise.all(
    Array.from({ length: DRAIN_FLEET }, (_, i) =>
      c.env.DRAINER.get(c.env.DRAINER.idFromName(`drainer-${i}`))
        .fetch("https://do/stop", { method: "POST" })
        .then((r) => r.json()),
    ),
  );
  return c.json({ stopped: true, results });
});
admin.get("/drain-do/status", async (c) => {
  const results = await Promise.all(
    Array.from({ length: DRAIN_FLEET }, (_, i) =>
      c.env.DRAINER.get(c.env.DRAINER.idFromName(`drainer-${i}`))
        .fetch("https://do/status")
        .then((r) => r.json()),
    ),
  );
  const totalMoved = results.reduce((a: number, r) => a + ((r as {moved?:number}).moved ?? 0), 0);
  const activeCount = results.filter((r) => (r as {active?:boolean}).active).length;
  return c.json({ active: activeCount, total_moved: totalMoved, workers: results });
});

// Chunk text to R2 (engram#384) — POST /admin/chunk-mover/start|stop,
// GET /admin/chunk-mover/status. One ChunkMoverDO walks conversation_chunks
// by rowid (optionally one org), copying text into CHUNKS ("copy"),
// checking every copy against D1 ("verify", optionally {repair: true}), or
// emptying the column of rows whose copy it has just checked ("clear",
// {maxClears} required); or it lists CHUNKS for objects no row points at
// ("orphans", engram#557). Only clear writes to D1. The body goes to the
// object as sent and is validated there (parseStart); the status reports
// counts and chunk ids only. ?db=SHARD_X walks a shard instead of the main
// database, with that database's own walker (engram#394).
const passThrough = async (r: Response) =>
  new Response(await r.text(), {
    status: r.status,
    headers: { "content-type": "application/json" },
  });
/** The walker for ?db=, and the URL to ask it; null when no such database is bound. */
function chunkMoverFor(env: Env, db: string | undefined, path: string) {
  const binding = db || "DB";
  if (!databaseNamed(env, binding)) return null;
  return {
    stub: env.CHUNK_MOVER.get(env.CHUNK_MOVER.idFromName(chunkMoverName(binding))),
    url: `https://do${path}?db=${encodeURIComponent(binding)}`,
  };
}
const unknownDb = (c: Context<{ Bindings: Env }>) =>
  c.json({ error: "unknown or unbound database" }, 400);
admin.post("/chunk-mover/start", async (c) => {
  const m = chunkMoverFor(c.env, c.req.query("db"), "/start");
  if (!m) return unknownDb(c);
  const body = await c.req.text();
  return passThrough(await m.stub.fetch(m.url, { method: "POST", body: body || "{}" }));
});
admin.post("/chunk-mover/stop", async (c) => {
  const m = chunkMoverFor(c.env, c.req.query("db"), "/stop");
  if (!m) return unknownDb(c);
  return passThrough(await m.stub.fetch(m.url, { method: "POST" }));
});
admin.get("/chunk-mover/status", async (c) => {
  const m = chunkMoverFor(c.env, c.req.query("db"), "/status");
  if (!m) return unknownDb(c);
  return passThrough(await m.stub.fetch(m.url));
});

// Moving one organization to another database (engram#394 step 4). One
// step per call, in order: start, copy (until every table says done) while
// the organization stays online, catchup, pause, catchup again (until done),
// verify, finish. abort undoes a move that has not finished. See
// services/org-move.ts for what each step does and does not touch.
//   POST /admin/org-move/start   {"org": "...", "to": "SHARD_X"}
//   POST /admin/org-move/copy    {"org": "...", "table": "messages", "after": 0, "limit": 50}
//   POST /admin/org-move/catchup {"org": "..."}   until done; stop if replayed stays 0
//   POST /admin/org-move/pause   {"org": "..."}   the organization is offline from here
//   GET  /admin/org-move/verify?org=...
//   POST /admin/org-move/finish  {"org": "..."}
//   POST /admin/org-move/resume  {"org": "..."}   reopen the source and keep both copies
//   POST /admin/org-move/abort   {"org": "..."}
//   POST /admin/org-move/drop    {"org": "..."}   a week after finish, until done;
//                                "seen": n, "gone": [ids] once what it named was looked at
async function moveRoute(c: Context<{ Bindings: Env }>, run: () => Promise<unknown>) {
  try {
    return c.json(await run());
  } catch (err) {
    if (err instanceof MoveError) return c.json({ error: err.message }, err.status);
    throw err;
  }
}
async function moveBody(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown>> {
  try {
    return (await c.req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}
const needOrg = (org: unknown): string => {
  if (typeof org !== "string" || org === "") throw new MoveError("pass the organization's id as org", 400);
  return org;
};
function moveCommand(c: Context<{ Bindings: Env }>, org: unknown, run: () => Promise<unknown>) {
  return moveRoute(c, () => withMoveCommand(c.env.DB, needOrg(org), c.req.path, run));
}
admin.post("/org-move/start", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, async () => {
    if (typeof b.to !== "string") throw new MoveError("pass the database to move to as to", 400);
    const m = await startMove(c.env, needOrg(b.org), b.to);
    return {
      org: m.org,
      from: m.from,
      to: m.to,
      state: m.paused ? "moving" : "live",
      next: "copy each table in order while the organization stays online, then catchup, pause, catchup, verify, finish",
      tables: MOVED_TABLES,
    };
  });
});
admin.post("/org-move/copy", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, async () => {
    const table = b.table as MovedTable;
    if (!MOVED_TABLES.includes(table)) throw new MoveError(`table must be one of ${MOVED_TABLES.join(", ")}`, 400);
    const after = Number(b.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new MoveError("after must be a rowid", 400);
    const limit = Number(b.limit ?? COPY_PAGE);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > COPY_PAGE_MAX) {
      throw new MoveError(`limit must be between 1 and ${COPY_PAGE_MAX}`, 400);
    }
    const move = await currentMove(c.env, needOrg(b.org));
    return copyPage(c.env, move, table, after, limit);
  });
});
admin.post("/org-move/catchup", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, async () => catchUp(c.env, await currentMove(c.env, needOrg(b.org))));
});
admin.post("/org-move/pause", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, async () => {
    const m = await pauseMove(c.env, needOrg(b.org));
    return {
      org: m.org,
      from: m.from,
      to: m.to,
      state: "moving",
      next: "wait a minute for requests already under way, then catchup until done, verify, finish",
    };
  });
});
admin.get("/org-move/verify", async (c) =>
  moveRoute(c, async () => verifyMove(await currentMove(c.env, needOrg(c.req.query("org"))))),
);
admin.post("/org-move/finish", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, () => finishMove(c.env, needOrg(b.org)));
});
admin.post("/org-move/resume", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, async () => {
    const move = await resumeMove(c.env, needOrg(b.org));
    return { org: move.org, home: move.from, to: move.to, state: "live" };
  });
});
admin.post("/org-move/abort", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, () => abortMove(c.env, needOrg(b.org)));
});
admin.post("/org-move/drop", async (c) => {
  const b = await moveBody(c);
  return moveCommand(c, b.org, async () => {
    const seen = b.seen ?? 0;
    if (typeof seen !== "number" || !Number.isInteger(seen) || seen < 0) {
      throw new MoveError("seen is the number the last refusal named", 400);
    }
    const gone = b.gone ?? [];
    if (!Array.isArray(gone) || !gone.every((id): id is string => typeof id === "string")) {
      throw new MoveError("gone is a list of row ids", 400);
    }
    return dropOldCopy(c.env, needOrg(b.org), { seen, gone });
  });
});

// POST /admin/reindex-tags?after=<rowid>&pages=<n> — rebuild missing
// conversation_tags rows from conversations.tags (engram#562).
//
// Tag filters read the junction index, not the JSON column, so a
// conversation whose index rows are missing is invisible to every tag
// filter while its data is intact. Two paths left rows missing: the
// organization merge, which repointed conversations but not their index
// rows (the purge of the source then deleted them), and the welcome
// conversation seeded at signup before it wrote its index rows
// (engram#248, fixed in #427).
//
// Insert-only and idempotent: the JSON column is the source of truth, and
// INSERT OR IGNORE never touches a row that exists. Paged by conversation
// rowid, one statement per page, instead of a migration: D1 runs one
// statement at a time and a migration file runs as one request, so a
// whole-table backfill would hold the database for seconds while every
// other request waits. Call again with `after=next_after` until `done`.
// ---------------------------------------------------------------------------
const TAG_REINDEX_PAGE = 500;
admin.post("/reindex-tags", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const after = Math.max(0, parseInt(c.req.query("after") ?? "0", 10) || 0);
  const pages = Math.min(40, Math.max(1, parseInt(c.req.query("pages") ?? "10", 10) || 10));

  const top =
    (await db.prepare("SELECT MAX(rowid) AS top FROM conversations").first<{
      top: number | null;
    }>())?.top ?? 0;

  let next = after;
  let inserted = 0;
  for (let i = 0; i < pages && next < top; i++) {
    const upto = Math.min(next + TAG_REINDEX_PAGE, top);
    const res = await reindexConversationTagsRange(db, next, upto);
    inserted += (res.meta as { changes?: number } | undefined)?.changes ?? 0;
    next = upto;
  }

  const done = next >= top;
  return c.json({
    after,
    next_after: next,
    top,
    inserted,
    done,
    ...(done ? {} : { hint: `POST /admin/reindex-tags?after=${next}&pages=${pages}${sameDatabase(c.req.query("db"))}` }),
  });
});

// GET /admin/db-stats — the size D1 gives for a database: size_bytes vs the
// 10 GB cap is how close we are to re-wedging. Free space and per-table byte
// sizes are added where SQLite allows them. D1 refuses both, and the answer
// says so in pragma_error and dbstat_error. Read-only; safe to call anytime.
admin.get("/db-stats", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const out: Record<string, unknown> = { cap_bytes: D1_MAX_BYTES };
  try {
    out.size_bytes = await databaseSize(db);
  } catch (e) {
    out.size_error = e instanceof Error ? e.message : String(e);
  }
  try {
    const pc = await db.prepare("PRAGMA page_count").first<{ page_count: number }>();
    const ps = await db.prepare("PRAGMA page_size").first<{ page_size: number }>();
    const fl = await db.prepare("PRAGMA freelist_count").first<{ freelist_count: number }>();
    const pageCount = pc?.page_count ?? 0;
    const pageSize = ps?.page_size ?? 0;
    const freelist = fl?.freelist_count ?? 0;
    out.page_size = pageSize;
    out.page_count = pageCount;
    out.freelist_pages = freelist;
    out.freelist_bytes = freelist * pageSize;
  } catch (e) {
    out.pragma_error = e instanceof Error ? e.message : String(e);
  }
  // Per-table sizes (best effort — dbstat may not be compiled in).
  try {
    const t = await db.prepare(
      "SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC",
    ).all<{ name: string; bytes: number }>();
    out.tables = t.results ?? [];
  } catch (e) {
    out.dbstat_error = e instanceof Error ? e.message : String(e);
  }
  return c.json(out);
});

// GET /admin/database-sizes — every database's size against the 10 GB cap,
// its change over a day and a week and what its last nightly clear did, as
// in the daily report, with the hourly readings of the last 8 days
// (engram#862). It reads only the small table of readings.
admin.get("/database-sizes", async (c) => {
  return c.json({ databases: await storageReport(c.env), readings: await recentReadings(c.env) });
});

admin.post("/reclaim-space", async (c) => {
  // One database at a time: ?db=SHARD_<NAME> for a shard, the main one by
  // default (engram#394).
  const db = databaseNamed(c.env, c.req.query("db"));
  if (!db) return c.json({ error: "unknown or unbound database" }, 400);
  const scope = c.req.query("scope") ?? "logs";
  const result: Record<string, unknown> = { scope };
  // audit_log — held to its stated retention floor, never wiped. This was an
  // unfiltered `DELETE FROM audit_log`: one click on the space lever erased
  // every auth and access event the product had ever recorded, the opposite
  // of the retention window a reviewer is promised and the nightly cron
  // enforces. The lever now runs that same bounded job on demand, so the
  // most it can remove is what retention would have removed tonight anyway.
  // Both logs are kept in the main database only.
  const main = db === c.env.DB;
  if (main) try {
    result.audit_log_deleted = await enforceAuditRetention(c.env);
    result.audit_log_retention_days = AUDIT_RETENTION_DAYS;
  } catch (e) {
    result.audit_log_error = e instanceof Error ? e.message : String(e);
  }
  // email_log — keep the last 7 days for the admin section, drop the rest.
  if (main) try {
    const r = await db
      .prepare("DELETE FROM email_log WHERE sent_at < datetime('now','-7 days')")
      .run();
    result.email_log_deleted = r.meta?.changes ?? 0;
  } catch (e) {
    result.email_log_error = e instanceof Error ? e.message : String(e);
  }
  if (scope === "fts") {
    // Emergency space lever. Since migration 0035 the index is contentless,
    // so this no longer frees a duplicate copy of chunk_text (there isn't
    // one) — it frees the ~660MB index itself. Keyword search degrades to
    // semantic-only until POST /admin/backfill-fts rebuilds it, and
    // fts_rowid stamps must be cleared too or the backfill will skip every
    // row it already marked. No user data is lost either way.
    try {
      await db.prepare("UPDATE conversation_chunks SET fts_rowid = NULL").run();
      const r = await db.prepare("DELETE FROM chunks_fts_v2").run();
      result.chunks_fts_deleted = r.meta?.changes ?? 0;
    } catch (e) {
      result.chunks_fts_error = e instanceof Error ? e.message : String(e);
    }
  }
  // An operator just deleted data on purpose; that belongs in the log line.
  console.log(`[admin] reclaim-space ${JSON.stringify(result)}`);
  return c.json({ reclaimed: true, ...result });
});

// GET /admin/audit/:orgId — query audit logs for an organization
admin.get("/audit/:orgId", async (c) => {
  const orgId = c.req.param("orgId");
  const limit = Math.min(Number(c.req.query("limit") || "50"), 200);
  const offset = Number(c.req.query("offset") || "0");
  const action = c.req.query("action");

  const result = await getAuditLogs(c.env.DB, orgId, {
    limit,
    offset,
    action: action || undefined,
  });

  return c.json({ logs: result.results, count: result.results.length });
});

admin.post("/backfill/compress", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const batchSize = Math.min(Math.max(body.batch_size ?? 500, 1), 1000);

  // This legacy backfill is main-only. Never rewrite a rollback copy
  // or a row edited since compression started.
  const eligible = `content_encoding IS NULL AND NOT EXISTS (
    SELECT 1 FROM org_databases d WHERE d.organization_id = messages.organization_id
    AND (d.binding <> 'DB' OR d.state <> 'live')
  )`;
  const countResult = await c.env.DB
    .prepare(`SELECT COUNT(*) as cnt FROM messages WHERE ${eligible}`)
    .first<{ cnt: number }>();
  const remaining = countResult?.cnt ?? 0;

  if (remaining === 0) {
    return c.json({ status: "done", processed: 0, remaining: 0 });
  }

  // Fetch a batch of uncompressed messages
  const rows = await c.env.DB
    .prepare(
      `SELECT id, organization_id, content FROM messages WHERE ${eligible} LIMIT ?`
    )
    .bind(batchSize)
    .all<{ id: string; organization_id: string; content: string }>();

  if (!rows.results || rows.results.length === 0) {
    return c.json({ status: "done", processed: 0, remaining: 0 });
  }

  // Compress each message
  const updates = await Promise.all(
    rows.results.map(async (row) => {
      const { content, encoding } = await compressContent(row.content);
      // Mark uncompressed messages as 'raw' so they're excluded from
      // future backfill queries (distinguishes "checked, too small" from
      // "never processed").
      return { row, content, encoding: encoding ?? "raw" };
    })
  );

  // Batch update
  const stmts = updates.map((u) =>
    c.env.DB
      .prepare(
        `UPDATE messages SET content = ?, content_encoding = ? WHERE id = ? AND organization_id = ? AND content = ? AND ${eligible} RETURNING id`
      )
      .bind(u.content, u.encoding, u.row.id, u.row.organization_id, u.row.content)
  );
  const results = await c.env.DB.batch(stmts);
  const applied = updates.filter((_, i) => results[i].results.length > 0);

  const compressed = applied.filter((u) => u.encoding === ENCODING_GZIP).length;
  const skipped = applied.length - compressed;

  return c.json({
    status: "progress",
    processed: applied.length,
    compressed,
    skipped_too_small: skipped,
    remaining: remaining - applied.length,
  });
});

admin.get("/student-partners", async c => {
  const partners = await c.env.DB.prepare(`SELECT p.*,o.email FROM student_partners p
    JOIN organizations o ON o.id=p.owner_id WHERE o.deleted_at IS NULL ORDER BY p.created_at DESC`).all();
  const commissions = await c.env.DB.prepare("SELECT * FROM student_commissions ORDER BY created_at DESC").all();
  return c.json({partners:partners.results,commissions:commissions.results});
});

admin.patch("/student-partners/:id", async c => {
  const body = await c.req.json<{status?:string}>().catch(()=>null);
  const status = body?.status;
  if (!status || !["approved","disabled","paid","rejected"].includes(status))
    return c.json({error:"invalid_status"},400);
  const sql = status==="paid" || status==="rejected"
    ? "UPDATE student_commissions SET status=?, reviewed_at=CURRENT_TIMESTAMP WHERE session_id=? AND status='pending'"
    : "UPDATE student_partners SET status=? WHERE code=?";
  const result = await c.env.DB.prepare(sql).bind(status,c.req.param("id")).run();
  return result.meta.changes ? c.json({ok:true}) : c.json({error:"missing_or_reviewed"},409);
});
