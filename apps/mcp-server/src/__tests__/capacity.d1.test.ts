import { expect, it, vi } from "vitest";
import { Miniflare } from "miniflare";
import { applyAllMigrations } from "./miniflare.js";
import {
  applyImport,
  capacityCheckout,
} from "../services/capacity-checkout.js";
import {
  available,
  monthly,
  plans,
  recordEmbedding,
  accountPlan,
} from "../services/capacity.js";
import {
  checkAndTrackMessages,
  checkAndTrackStorage,
} from "../services/tier.js";
import type { Env } from "../types.js";

it("isolates credits, handles retries and refunds and preserves raw counters", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {fetch(){return new Response()}}",
    d1Databases: ["DB"],
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    const env = {
      DB: db,
      CAPACITY_PRICES: '{"max_0_0":"price_max"}',
      CAPACITY_SALES: "on",
      CAPACITY_PORTAL:"bpc_test",
    } as unknown as Env;
    await db
      .prepare(
        "INSERT INTO organizations(id,name,tier,stripe_customer_id,capacity_plan) VALUES ('a','sample','pro','cus_a','max_0_0'), ('b','other','pro','cus_b',NULL)",
      )
      .run();
    expect(await available(env)).toBe(false);
    expect(await capacityCheckout(env, "a", "__proto__")).toBeUndefined();
    await db
      .prepare(
        "INSERT INTO database_sizes VALUES ('DB',datetime('now'),1),('SHARD_A',datetime('now'),1)",
      )
      .run();
    expect(await available(env)).toBe(true);
    await db
      .prepare(
        "UPDATE organizations SET stripe_subscription_id='sub_b' WHERE id='b'",
      )
      .run();
    env.STRIPE_PRICE_ID_PRO = "price_pro";
    const stripe = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        const path = String(url);
        if (path.endsWith("/prices/price_max"))
          return Response.json({
            currency: "usd",
            active: true,
            unit_amount: 2700,
            recurring: { interval: "month" },
          });
        if (path.endsWith("/customers/cus_b"))
          return Response.json({
            id: "cus_b",
            metadata: { organization_id: "b" },
          });
        if (path.endsWith("/subscriptions/sub_b"))
          return Response.json({
            customer: "cus_b",
            status: "active",
            items: { data: [{ id: "si_b", price: { id: "price_pro" } }] },
          });
        expect(path).toMatch(/billing_portal\/sessions$/);
        const form = new URLSearchParams(String(init?.body));
        expect(
          form.get("flow_data[subscription_update_confirm][items][0][price]"),
        ).toBe("price_max");
        return Response.json({ url: "https://example.com/confirm" });
      });
    try {
      expect(await capacityCheckout(env, "b", "max_0_0")).toBe(
        "https://example.com/confirm",
      );
    } finally {
      stripe.mockRestore();
    }
    await db
      .prepare(
        "UPDATE database_sizes SET size_bytes=8000000000 WHERE binding='DB'",
      )
      .run();
    expect(await available(env)).toBe(false);
    expect(plans.max_0_0.cents).toBe(2700);
    expect((await accountPlan(db, "a", "pro"))?.files).toBe(20 * 1024 ** 3);
    expect((await checkAndTrackStorage(db, "a", "pro", 3000000)).allowed).toBe(
      true,
    );
    expect((await checkAndTrackStorage(db, "a", "pro", 1)).allowed).toBe(false);
    const event = {
      payment_intent: "pi_one",
      paid_at: Math.floor(Date.now() / 1000),
      payment_status: "paid",
      mode: "payment",
      customer: "cus_a",
      amount_total: 1900,
      currency: "usd",
      metadata: { organization_id: "a", offer: "import50" },
    };
    await expect(
      applyImport(env, { ...event, customer: "cus_b" }),
    ).rejects.toThrow();
    await applyImport(env, event);
    await applyImport(env, event);
    await recordEmbedding(db, "a", ["abc", "def"]);
    expect((await checkAndTrackMessages(db, "a", "pro", 350000)).allowed).toBe(
      true,
    );
    expect((await checkAndTrackMessages(db, "a", "pro", 1)).allowed).toBe(
      false,
    );
    expect((await checkAndTrackMessages(db, "b", "pro", 100001)).allowed).toBe(
      false,
    );
    expect(
      (await checkAndTrackMessages(db, "a", "pro", 300001, "2099-01")).allowed,
    ).toBe(false);
    await applyImport(env, { ...event, amount: 1900, refunded: true }, true);
    await applyImport(env, event);
    const row = await db
      .prepare(
        "SELECT * FROM usage WHERE organization_id='a' AND messages_stored>0",
      )
      .first();
    expect(row).toMatchObject({
      messages_stored: 350000,
      import_credit: 0,
      embedding_chars: 6,
      embedding_vectors: 2,
    });
    expect(monthly("pro", true, row).messages_per_month).toBe(300000);
    await db.prepare("UPDATE organizations SET tier='free' WHERE id='a'").run();
    expect(await accountPlan(db, "a", "pro")).toBeUndefined();
  } finally {
    await mf.dispose();
  }
}, 60000);
