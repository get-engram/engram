import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STRIPE_TIMEOUT_MS,
  createCheckoutSession,
  getCustomer,
  isStripeTimeoutError,
} from "../services/stripe.js";
import { syncOrganizationFromStripe } from "../services/stripe-sync.js";
import { checkoutForOrg } from "../services/checkout.js";
import type { Env } from "../types.js";

function makeTimeoutError(): DOMException {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

function makeMockEnv(orgRow: Record<string, unknown> | null): Env {
  const stmt = {
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(orgRow),
    run: vi.fn().mockResolvedValue({ success: true }),
    all: vi.fn().mockResolvedValue({ results: [] }),
  };
  return {
    STRIPE_SECRET_KEY: "sk_test_123",
    STRIPE_PRO_PRICE_ID: "price_pro_123",
    STRIPE_TEAM_PRICE_ID: "price_team_123",
    DB: {
      prepare: vi.fn().mockReturnValue(stmt),
    },
  } as unknown as Env;
}

describe("Stripe timeout guard (engram#847)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("exports a positive STRIPE_TIMEOUT_MS and detects TimeoutError", () => {
    expect(STRIPE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(isStripeTimeoutError(makeTimeoutError())).toBe(true);
    expect(isStripeTimeoutError(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isStripeTimeoutError(new Error("network failure"))).toBe(false);
  });

  it("passes an AbortSignal to fetch in getCustomer and createCheckoutSession", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cus_123", email: "a@b.com", metadata: {} }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cs_123", url: "https://checkout.stripe.com/c/pay/cs_123" }), {
          status: 200,
        }),
      );

    await getCustomer("sk_test_123", "cus_123");
    await createCheckoutSession("sk_test_123", {
      customerId: "cus_123",
      priceId: "price_pro_123",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/cancel",
      organizationId: "org_1",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(firstInit?.signal).toBeInstanceOf(AbortSignal);
    expect(secondInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("syncOrganizationFromStripe passes AbortSignal and returns stripe_api_error on TimeoutError", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "cus_123",
            email: "owner@example.com",
            metadata: { organization_id: "org_1" },
          }),
          { status: 200 },
        ),
      )
      .mockRejectedValueOnce(makeTimeoutError());

    const env = makeMockEnv(null);
    const result = await syncOrganizationFromStripe(env, {
      id: "org_1",
      tier: "free",
      stripe_customer_id: "cus_123",
    });

    expect(result).toEqual({
      synced: false,
      reason: "stripe_api_error",
      tier: "free",
    });
    const subInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(subInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("checkoutForOrg returns 503 stripe_timeout with try-again message on TimeoutError", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "cus_123",
            email: "owner@example.com",
            metadata: { organization_id: "org_1" },
          }),
          { status: 200 },
        ),
      )
      .mockRejectedValueOnce(makeTimeoutError());

    const env = makeMockEnv({
      id: "org_1",
      tier: "free",
      stripe_customer_id: "cus_123",
      email: "owner@example.com",
    });

    const outcome = await checkoutForOrg(env, "org_1", {
      priceId: "price_pro_123",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/cancel",
    });

    expect(outcome).toEqual({
      kind: "error",
      status: 503,
      body: {
        error: "stripe_timeout",
        message: "Stripe took too long to respond. Please try again in a moment.",
      },
    });
    const subInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(subInit?.signal).toBeInstanceOf(AbortSignal);
  });
});
