import type { Env } from "../types.js";
import { available, packs, plans, prices, planForPrice } from "./capacity.js";
import { checkoutForOrg } from "./checkout.js";
import { resolveCachedCustomer } from "./stripe-customer.js";
import { createCheckoutSession, getPrice, stripeFetch } from "./stripe.js";

export async function capacityCheckout(env: Env, id: string, key: string) {
  const pack = Object.hasOwn(packs, key) ? packs[key] : undefined;
  const plan = Object.hasOwn(plans, key) ? plans[key] : undefined;
  if ((!pack && !plan) || !(await available(env))) return;
  const priceId = prices(env)[key];
  if (!priceId) return;
  const org = await env.DB.prepare(
    "SELECT id,tier,stripe_customer_id,stripe_subscription_id,capacity_plan,payment_paused_tier,messages_stored_total FROM organizations WHERE id=? AND deleted_at IS NULL",
  )
    .bind(id)
    .first<{
      id: string;
      tier: string;
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
      capacity_plan: string | null;
      payment_paused_tier: string | null;
      messages_stored_total: number;
    }>();
  if (!org || org.payment_paused_tier || org.capacity_plan === key) return;
  const secret = env.STRIPE_SECRET_KEY;
  const price = await getPrice(secret, priceId);
  if (
    !price.active ||
    price.currency !== "usd" ||
    price.unit_amount !== (pack ?? plan)?.cents ||
    (pack ? price.recurring !== null : price.recurring?.interval !== "month")
  )
    return;
  const cancelUrl = env.APP_URL + "/dashboard";
  const successUrl = cancelUrl + "?capacity=paid";
  if (plan && org.tier === "free" && !org.stripe_subscription_id) {
    const outcome = await checkoutForOrg(env, id, {
      priceId,
      quantity: 1,
      successUrl,
      cancelUrl,
      allowPromotionCodes: false,
    });
    return outcome.kind === "session" ? outcome.url : undefined;
  }
  if (org.tier !== "pro") return;
  const customer = await resolveCachedCustomer(env, org);
  if (!customer.ok || customer.ownership !== "own") return;
  if (pack) {
    const current = plans[org.capacity_plan ?? ""];
    if (
      org.messages_stored_total + pack.messages >
      1000000 + (current?.storage ?? 0)
    )
      return;
    return (
      await createCheckoutSession(secret, {
        priceId,
        customerId: customer.customerId,
        mode: "payment",
        organizationId: id,
        offer: key,
        allowPromotionCodes: false,
        successUrl,
        cancelUrl,
        submitMessage:
          "Adds import capacity through the end of the UTC calendar month of payment. Unused capacity expires. Your total storage limit stays the same.",
      })
    ).url;
  }
  if (!org.stripe_subscription_id || !plan || !env.CAPACITY_PORTAL) return;
  const sub = await stripeFetch<{
    customer: string;
    status: string;
    items: { data: { id: string; price: { id: string } }[] };
  }>(
    secret,
    "/subscriptions/" + encodeURIComponent(org.stripe_subscription_id),
  );
  if (
    sub.customer !== customer.customerId ||
    sub.status !== "active" ||
    sub.items.data.length !== 1
  )
    return;
  const item = sub.items.data[0];
  if (
    item.price.id === priceId ||
    (item.price.id !== env.STRIPE_PRICE_ID_PRO &&
      !planForPrice(env, item.price.id))
  )
    return;
  // Hosted confirmation shows the actual prorated amount before any change.
  const portal = await stripeFetch<{ url: string }>(
    secret,
    "/billing_portal/sessions",
    {
      configuration: env.CAPACITY_PORTAL,
      customer: customer.customerId,
      return_url: cancelUrl,
      "flow_data[type]": "subscription_update_confirm",
      "flow_data[subscription_update_confirm][subscription]":
        org.stripe_subscription_id,
      "flow_data[subscription_update_confirm][items][0][id]": item.id,
      "flow_data[subscription_update_confirm][items][0][price]": priceId,
      "flow_data[subscription_update_confirm][items][0][quantity]": 1,
    },
  );
  return portal.url;
}

export async function applyImport(
  env: Env,
  obj: Record<string, unknown>,
  refund = false,
) {
  const meta = obj.metadata as
    { offer?: string; organization_id?: string } | undefined;
  const key = meta?.offer;
  if (!key || !Object.hasOwn(packs, key)) return false;
  const pack = packs[key];
  if (!refund && (obj.mode !== "payment" || obj.payment_status !== "paid"))
    return true;
  if (refund && !obj.refunded) return true;
  if (
    !meta?.organization_id ||
    typeof obj.payment_intent !== "string" ||
    typeof obj.customer !== "string" ||
    obj.currency !== "usd" ||
    (refund ? obj.amount : obj.amount_total) !== pack.cents
  )
    throw Error("Import payment mismatch");
  // Payment identity also deduplicates distinct webhook events. A refund
  // arriving first leaves a tombstone and never grants the credit.
  const result = await env.DB.prepare(
    `INSERT INTO import_purchases(payment_id,organization_id,period,messages,cents,refunded)
    SELECT ?,id,strftime('%Y-%m',?,'unixepoch'),?,?,? FROM organizations
    WHERE id=? AND stripe_customer_id=? AND deleted_at IS NULL
    ON CONFLICT(payment_id) DO UPDATE SET refunded=max(import_purchases.refunded,excluded.refunded)
    RETURNING payment_id`,
  )
    .bind(
      obj.payment_intent,
      obj.paid_at,
      pack.messages,
      pack.cents,
      refund ? 1 : 0,
      meta.organization_id,
      obj.customer,
    )
    .first();
  if (!result) throw Error("Import customer mismatch");
  return true;
}
