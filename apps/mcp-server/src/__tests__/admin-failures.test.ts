import { expect, it } from "vitest";
import { failedPayments } from "../services/admin-failures.js";

it("separates paused Free accounts from terminal payment loss", () => {
  const account = { id: "org", stripe_customer_id: "cus", stripe_subscription_id: null, tier: "free" };
  const ended = { id: "s", customer: "cus", status: "canceled", cancellation_details: { reason: "payment_failed" } };
  const check = (status: string) => failedPayments([account], [{ ...ended, status }, ended]);
  expect(check("past_due")).toEqual({ org: "recovery" });
  expect(check("unpaid")).toEqual({ org: "ended" });
  expect(check("canceled")).toEqual({ org: "ended" });
  expect(check("active")).toEqual({});
  expect(failedPayments([account], [{ ...ended, cancellation_details: null }])).toEqual({});
  expect(failedPayments([{ ...account, tier: "pro" }], [ended])).toEqual({});
});
