import { describe, it, expect } from "vitest";
import {
  BILLING_REDIRECT_MAX_LENGTH,
  CHECKOUT_PLANS,
  billingRedirectOrigins,
  checkoutQuantity,
  invalidRedirectBody,
  parseBillingBody,
  parseCheckoutPlan,
  validateBillingRedirect,
} from "../services/billing-request.js";

/**
 * What a billing request may ask for, before Stripe is asked anything
 * (services/billing-request.ts). The routes and the tool are driven end to end
 * in billing-credential-floor.d1.test.ts; this pins the rules themselves.
 */

const ENV = { APP_URL: "https://app.example.test" };
const FALLBACK = "https://app.example.test/upgrade/success?session_id={CHECKOUT_SESSION_ID}";
const check = (raw: unknown, env: { APP_URL: string } = ENV) =>
  validateBillingRedirect("success_url", raw, env, FALLBACK);

describe("validateBillingRedirect", () => {
  it("uses the server's page when the field is absent", () => {
    expect(check(undefined)).toEqual({ ok: true, url: FALLBACK });
  });

  it("allows a page on APP_URL's origin or on the website", () => {
    expect(billingRedirectOrigins(ENV)).toEqual(["https://app.example.test", "https://getengram.app"]);
    for (const url of [
      "https://app.example.test/",
      "https://app.example.test/dashboard?x=1",
      "https://getengram.app/",
      "https://getengram.app/pricing?upgrade=cancelled",
    ]) {
      expect(check(url), url).toEqual({ ok: true, url });
    }
  });

  it("returns the address exactly as sent: the fragment and a literal {CHECKOUT_SESSION_ID} survive", () => {
    // What the dashboard's import flow sends today (engram-web startCheckout).
    const back = "https://getengram.app/dashboard#import-history";
    expect(check(back)).toEqual({ ok: true, url: back });
    // Re-serializing through URL would percent-encode the braces in a path,
    // and Stripe would no longer recognize the placeholder.
    const braces = "https://getengram.app/done/{CHECKOUT_SESSION_ID}?s={CHECKOUT_SESSION_ID}";
    expect(new URL(braces).href).not.toBe(braces);
    expect(check(braces)).toEqual({ ok: true, url: braces });
  });

  it.each([
    ["another site", "https://evil.example/x"],
    ["a lookalike subdomain", "https://getengram.app.evil.example/"],
    ["the site's name as a username", "https://getengram.app@evil.example/"],
    ["credentials before the site", "https://user@getengram.app/"],
    ["plain http", "http://getengram.app/"],
    ["a protocol-relative address", "//evil.example"],
    ["a relative path", "/dashboard"],
    ["a second slash after the origin", "https://getengram.app//evil.example/x"],
    // Parsing turns this into /x; it is refused as written, as the rule says.
    ["a second slash that a dot-dot segment would remove", "https://getengram.app//../x"],
    ["a dot segment that parses to a second slash", "https://getengram.app/.//evil.example"],
    ["an encoded dot segment that does the same", "https://getengram.app/%2e//evil.example"],
    ["javascript:", "javascript:alert(1)"],
    ["a backslash", "https://getengram.app\\@evil.example"],
    ["a backslash in the path", "https://getengram.app/\\evil.example"],
    // These three pass every other rule, so only the backslash and DEL
    // clauses refuse them (found by the P08 review).
    ["a backslash inside a path segment", "https://getengram.app/dashboard\\import-history"],
    ["backslashes in the query", "https://getengram.app/x?next=\\\\evil.example"],
    ["a DEL character", "https://getengram.app/\u007fx"],
    ["a tab", "https://getengram.app/\t/evil.example"],
    ["a newline", "https://getengram.app/\n/evil.example"],
    ["a space", "https://getengram.app/ x"],
    ["a non-breaking space", "https://getengram.app/\u00a0x"],
    ["a control character", "https://getengram.app/\u0000x"],
    ["a C1 control character", "https://getengram.app/\u0085x"],
    ["another port", "https://getengram.app:8443/"],
    ["the bare origin, without a path", "https://getengram.app"],
    ["an upper-case scheme", "HTTPS://getengram.app/"],
    ["an empty string", ""],
  ])("refuses %s", (_, raw) => {
    expect(check(raw)).toEqual({ ok: false, field: "success_url" });
  });

  it("refuses anything that is not a string", () => {
    for (const raw of [null, 0, 1, true, false, {}, [], ["https://getengram.app/"], { href: "https://getengram.app/" }]) {
      expect(check(raw), JSON.stringify(raw)).toEqual({ ok: false, field: "success_url" });
    }
  });

  it("refuses an address over 2,048 characters, and allows one at the limit", () => {
    const base = "https://getengram.app/";
    const atLimit = base + "a".repeat(BILLING_REDIRECT_MAX_LENGTH - base.length);
    expect(atLimit.length).toBe(BILLING_REDIRECT_MAX_LENGTH);
    expect(check(atLimit)).toEqual({ ok: true, url: atLimit });
    expect(check(atLimit + "a")).toEqual({ ok: false, field: "success_url" });
  });

  it("names the field it refused", () => {
    expect(validateBillingRedirect("return_url", "https://evil.example/", ENV, FALLBACK)).toEqual({
      ok: false,
      field: "return_url",
    });
    expect(invalidRedirectBody({ field: "cancel_url" }, ENV)).toEqual({
      error: "invalid_redirect_url",
      field: "cancel_url",
      message: "cancel_url must be a page on https://app.example.test or https://getengram.app.",
    });
  });

  it("keeps the website allowed when APP_URL is the website, unset or unusable, and adds nothing else", () => {
    expect(billingRedirectOrigins({ APP_URL: "https://getengram.app" })).toEqual(["https://getengram.app"]);
    expect(billingRedirectOrigins({ APP_URL: "https://getengram.app/" })).toEqual(["https://getengram.app"]);
    expect(billingRedirectOrigins({ APP_URL: undefined as unknown as string })).toEqual(["https://getengram.app"]);
    expect(billingRedirectOrigins({ APP_URL: "not a url" })).toEqual(["https://getengram.app"]);
    expect(billingRedirectOrigins({ APP_URL: "javascript:alert(1)" })).toEqual(["https://getengram.app"]);
    expect(check("https://app.example.test/", { APP_URL: "https://getengram.app" })).toEqual({
      ok: false,
      field: "success_url",
    });
    // Local development serves APP_URL over http.
    expect(check("http://localhost:3000/dashboard", { APP_URL: "http://localhost:3000" })).toEqual({
      ok: true,
      url: "http://localhost:3000/dashboard",
    });
  });
});

describe("parseBillingBody", () => {
  it("reads an empty body as {}", () => {
    for (const text of ["", "  ", "\n"]) expect(parseBillingBody(text)).toEqual({ ok: true, body: {} });
  });

  it("reads a JSON object", () => {
    expect(parseBillingBody('{"plan":"team","quantity":3}')).toEqual({
      ok: true,
      body: { plan: "team", quantity: 3 },
    });
  });

  it("refuses text that is not JSON, and JSON that is not an object", () => {
    for (const text of ["{", "plan=pro", "[]", '["pro"]', '"pro"', "null", "1", "true"]) {
      expect(parseBillingBody(text), text).toEqual({ ok: false });
    }
  });
});

describe("parseCheckoutPlan", () => {
  it("treats an absent plan as Pro, which the CLI and older callers rely on", () => {
    expect(parseCheckoutPlan(undefined)).toBe("pro");
  });

  it("accepts the three plans checkout sells", () => {
    expect([...CHECKOUT_PLANS]).toEqual(["pro", "team", "student"]);
    for (const plan of CHECKOUT_PLANS) expect(parseCheckoutPlan(plan)).toBe(plan);
  });

  it("refuses anything else instead of reading it as Pro", () => {
    for (const raw of ["bogus", "Pro", "TEAM", " pro", "enterprise", "free", "", null, 1, {}, ["pro"]]) {
      expect(parseCheckoutPlan(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});

describe("checkoutQuantity", () => {
  it("Team: absent means the minimum; a whole number is kept, raised to the minimum", () => {
    expect(checkoutQuantity("team", undefined, 2)).toEqual({ ok: true, quantity: 2 });
    expect(checkoutQuantity("team", 1, 2)).toEqual({ ok: true, quantity: 2 });
    expect(checkoutQuantity("team", 2, 2)).toEqual({ ok: true, quantity: 2 });
    expect(checkoutQuantity("team", 5, 2)).toEqual({ ok: true, quantity: 5 });
    expect(checkoutQuantity("team", 999, 2)).toEqual({ ok: true, quantity: 999 });
    // A floor the caller raises (seats already in use, say) is honoured.
    expect(checkoutQuantity("team", 3, 4)).toEqual({ ok: true, quantity: 4 });
  });

  it("Team: refuses a fraction, a string, zero, a negative, more than 999 and non-numbers", () => {
    for (const raw of [2.5, "5", 0, -1, 1000, NaN, Infinity, null, true, [5], { n: 5 }]) {
      expect(checkoutQuantity("team", raw, 2), String(raw)).toEqual({ ok: false });
    }
  });

  it("Pro and Student are one seat, whatever is sent", () => {
    for (const plan of ["pro", "student"] as const) {
      for (const raw of [undefined, 1, 3, 999, 2.5, "5", -1, null]) {
        expect(checkoutQuantity(plan, raw, 1), `${plan} ${String(raw)}`).toEqual({ ok: true, quantity: 1 });
      }
    }
  });
});
