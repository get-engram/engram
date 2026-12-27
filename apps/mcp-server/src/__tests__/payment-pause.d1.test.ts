import { sendMaxoutNudges } from "../cron/maxout-nudge.js";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Miniflare } from "miniflare";
import {
  claimPauseNotice,
  clearPaymentPause,
  pauseForPayment,
  releasePauseNotice,
} from "../services/payment-pause.js";
import { syncOrganizationFromStripe } from "../services/stripe-sync.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * Pausing a plan whose renewal failed, and restoring it (engram#831),
 * against real SQLite with the real migrations.
 */
describe("payment pause (engram#831), against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "payment-pause" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
  }, 60_000);
  afterAll(async () => {
    await mf.dispose();
  });

  beforeEach(async () => {
    await db.prepare("DELETE FROM organizations").run();
    await db
      .prepare(
        "INSERT INTO organizations (id, name, email, tier, stripe_customer_id, stripe_subscription_id, seat_limit) VALUES ('org_p', 'P', 'p@example.com', 'team', 'cus_p', 'sub_p', 3)",
      )
      .run();
  });

  const org = () =>
    db
      .prepare("SELECT tier, stripe_subscription_id, seat_limit, payment_paused_tier, payment_paused_at FROM organizations WHERE id = 'org_p'")
      .first<{ tier: string; stripe_subscription_id: string; seat_limit: number; payment_paused_tier: string | null; payment_paused_at: string | null }>();

  const set = (sql: string) => db.prepare(`UPDATE organizations SET ${sql} WHERE id = 'org_p'`).run();

  it("moves the org to Free and keeps its plan, subscription and seats", async () => {
    expect(await pauseForPayment(db, "org_p", "sub_p")).toBe("team");
    const o = await org();
    expect(o).toMatchObject({ tier: "free", stripe_subscription_id: "sub_p", seat_limit: 3, payment_paused_tier: "team" });
    expect(o?.payment_paused_at).toBeTruthy();
  });

  it("pauses once: a second failure keeps the plan it came from", async () => {
    await pauseForPayment(db, "org_p", "sub_p");
    expect(await pauseForPayment(db, "org_p", "sub_p")).toBe("team");
    expect((await org())?.payment_paused_tier).toBe("team");
  });

  it("forgets the pause when the plan is active again", async () => {
    await pauseForPayment(db, "org_p", "sub_p");
    await set("tier = 'team'"); // what the active-subscription update does
    await clearPaymentPause(db, "org_p");
    expect(await org()).toMatchObject({ tier: "team", payment_paused_tier: null, payment_paused_at: null });
  });

  it.each([
    ["a subscription the org has replaced", "stripe_subscription_id = 'sub_newer'"],
    ["an admin grant still in its grace window", "grace_ends_at = datetime('now', '+3 days')"],
    ["a deleted org", "deleted_at = datetime('now')"],
    ["a Free org", "tier = 'free'"],
    ["an Enterprise org", "tier = 'enterprise'"],
  ])("leaves %s alone", async (_why, cols) => {
    await set(cols);
    const before = await org();
    expect(await pauseForPayment(db, "org_p", "sub_p")).toBeNull();
    expect(await org()).toEqual(before);
  });

  it("pauses after a grace window has ended", async () => {
    await set("grace_ends_at = datetime('now', '-1 day')");
    expect(await pauseForPayment(db, "org_p", "sub_p")).toBe("team");
  });

  describe("the one paused-plan email", () => {
    it("is claimed once per pause, and can be given back after a failed send", async () => {
      expect(await claimPauseNotice(db, "org_p")).toBe(false); // not paused
      await pauseForPayment(db, "org_p", "sub_p");
      expect(await claimPauseNotice(db, "org_p")).toBe(true);
      expect(await claimPauseNotice(db, "org_p")).toBe(false);
      await releasePauseNotice(db, "org_p");
      expect(await claimPauseNotice(db, "org_p")).toBe(true);
    });

    it("is owed again after the plan was restored and paused anew", async () => {
      await pauseForPayment(db, "org_p", "sub_p");
      await claimPauseNotice(db, "org_p");
      await set("tier = 'team'");
      await clearPaymentPause(db, "org_p");
      await pauseForPayment(db, "org_p", "sub_p");
      expect(await claimPauseNotice(db, "org_p")).toBe(true);
    });
  });

  describe("the Stripe reconcile and a past_due subscription", () => {
    const INVOICE_PAGE = "https://invoice.stripe.com/i/acct_test/test_p";
    let env: Env;
    let emails: Array<Record<string, unknown>>;
    let subscriptionStatus: string;
    let endedAt: number | null;
    let invoice: Record<string, unknown>;

    beforeEach(() => {
      env = { ...createMockEnv(db), APP_URL: "https://app.example.com", ADMIN_SECRET: "admin_test" } as unknown as Env;
      subscriptionStatus = "past_due";
      emails = [];
      endedAt = null;
      invoice = {
        id: "in_p",
        status: "open",
        billing_reason: "subscription_cycle",
        amount_due: 2700,
        currency: "usd",
        next_payment_attempt: 1_794_614_400,
        hosted_invoice_url: INVOICE_PAGE,
      };
      const reply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/api/email/")) {
            emails.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return reply(200, { sent: true });
          }
          if (/\/v1\/customers\//.test(url)) {
            return reply(200, { id: "cus_p", metadata: { organization_id: "org_p" } });
          }
          if (/\/v1\/invoices\//.test(url)) return reply(200, invoice);
          return reply(200, {
            data: [
              {
                id: "sub_p",
                status: subscriptionStatus,
                latest_invoice: "in_p",
                items: { data: [{ quantity: 3, price: { id: "price_team" } }] },
                cancel_at_period_end: false,
                cancel_at: null,
                canceled_at: null,
                ended_at: endedAt,
                cancellation_details: { reason: "payment_failed" },
              },
            ],
          });
        }),
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    const sync = () =>
      syncOrganizationFromStripe(env, { id: "org_p", tier: "team", stripe_customer_id: "cus_p", grace_ends_at: null });

    it("skips upgrade mail while paused and follows up once with the open invoice", async () => {
      await set("messages_stored_total = 12000");
      await sync();
      expect(await sendMaxoutNudges(env)).toBe(0);
      await set("payment_pause_notified_at = datetime('now', '-49 hours')");
      await sync();
      await sync();
      expect(emails).toHaveLength(2);
      expect(emails[1]).toMatchObject({ hosted_invoice_url: INVOICE_PAGE, paused: true });
      await set("payment_paused_tier = NULL, stripe_subscription_id = NULL");
      expect(await sendMaxoutNudges(env)).toBe(1);
    });

    it("does not follow up after the invoice is paid or backfill old cancellations", async () => {
      await sync();
      await set("payment_pause_notified_at = datetime('now', '-49 hours')");
      invoice.status = "paid";
      await sync();
      endedAt = Math.floor(Date.now() / 1000) - 172800;
      subscriptionStatus = "canceled";
      await sync();
      expect(emails).toHaveLength(1);
    });

    it("announces a recent missed failed cancellation only once", async () => {
      endedAt = Math.floor(Date.now() / 1000);
      subscriptionStatus = "canceled";
      await sync();
      await sync();
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({ to: "p@example.com", free_limit: 10000 });
    });

    it.each(["canceled", "unpaid"])("clears stale pause data after recovery ends (%s)", async status => {
      await sync();
      expect((await org())?.payment_paused_tier).toBe("team");
      // Simulate a previous downgrade that left the dashboard stuck in recovery.
      await set("stripe_subscription_id = NULL, churned_at = '2026-11-01 00:00:00'");
      subscriptionStatus = status;
      await sync();
      const row = await db.prepare("SELECT * FROM organizations WHERE id = 'org_p'").first();
      expect(row).toMatchObject({
        tier: "free", stripe_subscription_id: null, payment_paused_tier: null,
        payment_paused_at: null, payment_pause_notified_at: null, churned_at: "2026-11-01 00:00:00",
      });
      expect(emails).toHaveLength(1);
    });

    it("pauses the plan and sends the paused email once, however many ticks run", async () => {
      await sync();
      await sync();
      expect((await org())?.tier).toBe("free");
      expect(emails).toEqual([
        {
          to: "p@example.com",
          tier: "team",
          paused: true,
          amount_due: 2700,
          currency: "usd",
          next_payment_attempt: "2026-11-14T00:00:00.000Z",
          hosted_invoice_url: INVOICE_PAGE,
          org_id: "org_p",
        },
      ]);
    });

    it("emails an org paused before the email existed", async () => {
      await pauseForPayment(db, "org_p", "sub_p");
      await sync();
      expect(emails).toHaveLength(1);
    });

    it("stays quiet when the webhook already sent it", async () => {
      await pauseForPayment(db, "org_p", "sub_p");
      await claimPauseNotice(db, "org_p");
      await sync();
      expect(emails).toEqual([]);
    });

    it("says nothing for an invoice that is not an open renewal", async () => {
      invoice.status = "paid";
      await sync();
      invoice.status = "open";
      invoice.billing_reason = "subscription_update";
      await sync();
      expect(emails).toEqual([]);
      expect((await org())?.tier).toBe("free"); // still paused
    });

    it("tries again on the next tick when the website could not send it", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const real = globalThis.fetch;
      let fail = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          if (fail && String(input).includes("/api/email/")) return new Response("down", { status: 500 });
          return real(input, init);
        }),
      );
      await sync();
      expect(emails).toEqual([]);
      fail = false;
      await sync();
      expect(emails).toHaveLength(1);
      errors.mockRestore();
    });
  });
});
