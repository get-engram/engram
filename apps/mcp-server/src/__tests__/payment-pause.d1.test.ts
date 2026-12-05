import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Miniflare } from "miniflare";
import { clearPaymentPause, pauseForPayment } from "../services/payment-pause.js";
import { applyAllMigrations } from "./miniflare.js";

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
        "INSERT INTO organizations (id, name, email, tier, stripe_subscription_id, seat_limit) VALUES ('org_p', 'P', 'p@example.com', 'team', 'sub_p', 3)",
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
});
