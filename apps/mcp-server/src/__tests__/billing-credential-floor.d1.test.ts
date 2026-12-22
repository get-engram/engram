import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import app from "../index.js";
import { BLACK_FRIDAY_ENDS_AT_MS } from "../services/black-friday.js";
import { BILLING_CONNECTOR_REFUSAL, BILLING_MEMBER_REFUSAL } from "../routes/guards.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * Who may reach billing, and what they may ask for, against real SQLite with
 * the real migrations, through the whole app: the real authMiddleware
 * resolves each credential from its row, as it does in production.
 *
 * - A connected app reached POST /api/billing/* as if it were the owner: the
 *   owner floor checked only for a seat, and an OAuth token carries none. An
 *   `engram:read engram:write` consent maps to read, search and write, so a
 *   scope check alone would not have stopped it either.
 * - A read-only key could open checkout and the portal.
 * - The body was read loosely: an unknown plan became Pro, Pro was sold at
 *   any quantity, a fractional Team quantity went on to Stripe, and the
 *   success, cancel and return addresses could point anywhere.
 *
 * Stripe is the global fetch, stubbed and recorded: "refused before Stripe"
 * is a count of zero requests, not a mock that went unconsulted. Every route
 * is probed with every credential, so the guard registered after a handler
 * would show up here as a route that answers past it.
 */

const WORKER = "https://mcp.example.test";
const APP_URL = "https://app.example.test";
const SITE = "https://getengram.app";
/** What the dashboard's import flow sends as success_url and cancel_url (engram-web startCheckout). */
const IMPORT_BACK = "https://getengram.app/dashboard#import-history";
const PRICE = {
  pro: "price_pro_floor",
  team: "price_team_floor",
  student: "price_student_floor",
  eduTeam: "price_edu_team_floor",
};

/** One request the worker made to Stripe. */
interface StripeCall {
  method: string;
  path: string;
  form: URLSearchParams;
}

/** Work handed to ctx.waitUntil (last-used stamps, usage counts), drained after each request. */
let background: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    background.push(p);
  },
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

async function settle() {
  while (background.length > 0) await Promise.allSettled(background.splice(0));
}

const ROUTES: Array<[string, unknown]> = [
  ["/api/billing/checkout", { plan: "pro" }],
  ["/api/billing/portal", {}],
  ["/api/billing/capacity", { key: "import50" }],
];

describe("Billing: who may reach it and what they may ask for, against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;
  let stripe: StripeCall[];
  let seq = 0;
  let sessions = 0;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "billing-credential-floor" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(() => {
    stripe = [];
    background = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.origin !== "https://api.stripe.com") throw new Error(`unexpected request to ${url}`);
        const method = init?.method ?? "GET";
        const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        stripe.push({ method, path: url.pathname, form });
        if (url.pathname === "/v1/customers") {
          if (method === "GET") return json({ data: [] });
          const org = form.get("metadata[organization_id]");
          return json({ id: `cus_${org}`, email: form.get("email"), metadata: { organization_id: org } });
        }
        // A cached customer is the org's own: the stub stamps it so.
        const cached = /^\/v1\/customers\/cus_(.+)$/.exec(url.pathname);
        if (cached) return json({ id: `cus_${cached[1]}`, metadata: { organization_id: cached[1] } });
        if (url.pathname === "/v1/subscriptions") return json({ data: [] });
        if (url.pathname === "/v1/checkout/sessions") {
          const id = `cs_floor_${++sessions}`;
          return json({ id, url: `https://checkout.stripe.test/${id}` });
        }
        if (url.pathname === "/v1/billing_portal/sessions") {
          return json({ id: "bps_floor", url: "https://billing.stripe.test/bps_floor" });
        }
        throw new Error(`unexpected Stripe request ${method} ${url.pathname}`);
      }),
    );
  });

  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const env = () =>
    ({
      ...createMockEnv(db),
      APP_URL,
      STRIPE_SECRET_KEY: "sk_test_floor",
      STRIPE_PRICE_ID_PRO: PRICE.pro,
      STRIPE_PRICE_ID_TEAM: PRICE.team,
      STRIPE_PRICE_ID_STUDENT: PRICE.student,
      STRIPE_PRICE_ID_EDU_TEAM: PRICE.eduTeam,
    }) as unknown as Env;

  const future = () => new Date(Date.now() + 300 * 86_400_000).toISOString().slice(0, 19).replace("T", " ");

  /**
   * A new organization (free unless told otherwise, no Stripe customer) and
   * one of each credential: the owner's full key, a read-only key and a
   * write-only key, a Team member's seat key, and a connected app's access
   * token, granted `engram:read engram:write`.
   */
  async function seed(
    opts: { email?: string | null; pausedTier?: string; customer?: boolean; student?: boolean } = {},
  ) {
    const n = ++seq;
    const org = `org_floor${n}`;
    await db
      .prepare(
        `INSERT INTO organizations
           (id, name, email, tier, seat_limit, payment_paused_tier, stripe_customer_id, student_verified_at, student_expires_at)
         VALUES (?, 'Org', ?, 'free', 5, ?, ?, ?, ?)`,
      )
      .bind(
        org,
        opts.email === undefined ? `owner${n}@example.test` : opts.email,
        opts.pausedTier ?? null,
        opts.customer ? `cus_${org}` : null,
        opts.student ? "2026-01-01 00:00:00" : null,
        opts.student ? future() : null,
      )
      .run();
    await db
      .prepare(
        "INSERT INTO seats (id, organization_id, email, role, accepted_at) VALUES (?, ?, ?, 'member', datetime('now'))",
      )
      .bind(`seat_floor${n}`, org, `member${n}@example.test`)
      .run();
    const key = async (id: string, scopes: string, seat: string | null) => {
      const raw = `engram_sk_live_${id.padEnd(32, "x").slice(0, 32)}`;
      await db
        .prepare(
          "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id) VALUES (?, ?, ?, ?, 'Key', ?, ?)",
        )
        .bind(id, org, await hashApiKey(raw), raw.slice(0, 20), scopes, seat)
        .run();
      return raw;
    };
    const connector = `engram_at_${`floor${n}`.padEnd(43, "z")}`;
    await db
      .prepare(
        "INSERT INTO oauth_access_tokens (token_hash, client_id, organization_id, scope, expires_at) VALUES (?, 'client_floor', ?, 'engram:read engram:write', datetime('now', '+1 hour'))",
      )
      .bind(await hashApiKey(connector), org)
      .run();
    return {
      org,
      owner: await key(`own${n}`, "read,write,search,delete", null),
      reader: await key(`rd${n}`, "read,search", null),
      writer: await key(`wr${n}`, "write", null),
      member: await key(`mem${n}`, "read,write,search,delete", `seat_floor${n}`),
      connector,
    };
  }

  /** POST a body (an object is sent as JSON, a string as written, undefined as no body). */
  async function post(path: string, key: string, body?: unknown) {
    const init: RequestInit = {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    const res = await app.fetch(new Request(`${WORKER}${path}`, init), env(), ctx);
    await settle();
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: json };
  }

  /** A manage_subscription call through /mcp, as an assistant makes it. */
  async function tool(key: string, args: Record<string, unknown>) {
    const res = await app.fetch(
      new Request(`${WORKER}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "manage_subscription", arguments: args },
        }),
      }),
      env(),
      ctx,
    );
    await settle();
    const text = await res.text();
    const message = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
      .find((m) => m.id === 1);
    expect(message, text).toBeDefined();
    const result = message?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    const raw = (result?.content ?? []).map((c) => c.text ?? "").join("\n");
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* a protocol message, not the tool's JSON */
    }
    return { isError: result?.isError === true || message?.error !== undefined, raw, body, error: message?.error };
  }

  const customerOf = async (org: string) =>
    (
      await db
        .prepare("SELECT stripe_customer_id FROM organizations WHERE id = ?")
        .bind(org)
        .first<{ stripe_customer_id: string | null }>()
    )?.stripe_customer_id ?? null;

  /** The one Checkout Session the worker asked Stripe for. */
  function sessionForm(): URLSearchParams {
    const created = stripe.filter((s) => s.path === "/v1/checkout/sessions");
    expect(created, JSON.stringify(stripe.map((s) => `${s.method} ${s.path}`))).toHaveLength(1);
    return created[0].form;
  }

  const billingAudit = async (org: string) =>
    (
      await db
        .prepare("SELECT action FROM audit_log WHERE organization_id = ? AND action LIKE 'subscription.%' ORDER BY rowid")
        .bind(org)
        .all<{ action: string }>()
    ).results.map((r) => r.action);

  // ---------------------------------------------------------------------------
  describe("the credential floor, on every route", () => {
    it("a connected app is refused on all three routes, even holding write, before Stripe and with no customer created", async () => {
      const o = await seed();
      for (const [path, body] of ROUTES) {
        expect(await post(path, o.connector, body), path).toEqual({
          status: 403,
          body: { error: "forbidden", message: BILLING_CONNECTOR_REFUSAL },
        });
      }
      expect(stripe).toEqual([]);
      expect(await customerOf(o.org)).toBeNull();
    });

    it("the owner's read-only key gets insufficient_scope on all three routes, before Stripe", async () => {
      const o = await seed();
      for (const [path, body] of ROUTES) {
        const res = await post(path, o.reader, body);
        expect(res.status, path).toBe(403);
        expect(res.body, path).toMatchObject({ error: "insufficient_scope", required: "write" });
      }
      expect(stripe).toEqual([]);
      expect(await customerOf(o.org)).toBeNull();
    });

    it("a Team member is refused on all three routes, as before", async () => {
      const o = await seed();
      for (const [path, body] of ROUTES) {
        expect(await post(path, o.member, body), path).toEqual({
          status: 403,
          body: { error: "forbidden", message: BILLING_MEMBER_REFUSAL },
        });
      }
      expect(stripe).toEqual([]);
    });

    it("the owner gets past the floor on all three routes", async () => {
      const o = await seed();
      // No customer yet: the portal has nothing to open, and asks Stripe nothing.
      expect(await post("/api/billing/portal", o.owner, {})).toMatchObject({
        status: 400,
        body: { error: "no_subscription" },
      });
      // Capacity sales are off in this environment.
      expect(await post("/api/billing/capacity", o.owner, { key: "import50" })).toMatchObject({
        status: 409,
        body: { error: "unavailable" },
      });
      expect(stripe).toEqual([]);

      const res = await post("/api/billing/checkout", o.owner, { plan: "pro" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ plan: "pro", quantity: 1 });
      expect(res.body.url).toMatch(/^https:\/\/checkout\.stripe\.test\/cs_floor_\d+$/);
      expect(sessionForm().get("line_items[0][price]")).toBe(PRICE.pro);
      expect(await customerOf(o.org)).toBe(`cus_${o.org}`);
    });

    it("write is the floor: the owner's write-only key gets past it", async () => {
      const o = await seed();
      expect(await post("/api/billing/portal", o.writer, {})).toMatchObject({
        status: 400,
        body: { error: "no_subscription" },
      });
      expect((await post("/api/billing/checkout", o.writer, {})).status).toBe(200);
    });

    it("Black Friday: the floor runs first, then the ended offer answers 410 as it has since November 28", async () => {
      expect(Date.now()).toBeGreaterThan(BLACK_FRIDAY_ENDS_AT_MS);
      const o = await seed();
      // What engram-web's claimBlackFriday sends for a signed-in reader.
      const body = { plan: "pro", offer: "black-friday" };
      expect(await post("/api/billing/checkout", o.connector, body)).toEqual({
        status: 403,
        body: { error: "forbidden", message: BILLING_CONNECTOR_REFUSAL },
      });
      expect((await post("/api/billing/checkout", o.reader, body)).body).toMatchObject({
        error: "insufficient_scope",
      });
      expect(await post("/api/billing/checkout", o.owner, body)).toMatchObject({
        status: 410,
        body: { error: "offer_ended" },
      });
      expect(stripe).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  describe("redirect addresses", () => {
    const REFUSED: unknown[] = [
      "https://evil.example/x",
      "https://getengram.app.evil.example/",
      "https://user@getengram.app/",
      "http://getengram.app/",
      "//evil.example",
      "https://getengram.app//evil.example/x",
      "javascript:alert(1)",
      "https://getengram.app\\@evil.example",
      "https://getengram.app/dashboard\\import-history",
      `${SITE}/${"a".repeat(2048)}`,
      42,
      null,
      ["https://getengram.app/"],
      {},
    ];

    it("checkout refuses each one, for success_url and cancel_url, before Stripe", async () => {
      const o = await seed();
      for (const field of ["success_url", "cancel_url"]) {
        for (const bad of REFUSED) {
          const res = await post("/api/billing/checkout", o.owner, { plan: "pro", [field]: bad });
          expect(res, `${field} ${JSON.stringify(bad).slice(0, 60)}`).toEqual({
            status: 400,
            body: {
              error: "invalid_redirect_url",
              field,
              message: `${field} must be a page on ${APP_URL} or ${SITE}.`,
            },
          });
        }
      }
      expect(stripe).toEqual([]);
      expect(await customerOf(o.org)).toBeNull();
    });

    it("the portal refuses each one as return_url before it looks up the customer", async () => {
      // A cached customer: had the address been checked after the lookup,
      // Stripe would have been asked for it.
      const o = await seed({ customer: true });
      for (const bad of REFUSED) {
        const res = await post("/api/billing/portal", o.owner, { return_url: bad });
        expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(400);
        expect(res.body).toMatchObject({ error: "invalid_redirect_url", field: "return_url" });
      }
      expect(stripe).toEqual([]);
    });

    it("forwards the website's import address byte for byte, fragment included", async () => {
      const o = await seed();
      // engram-web startCheckout(plan, "import").
      const res = await post("/api/billing/checkout", o.owner, {
        plan: "pro",
        success_url: IMPORT_BACK,
        cancel_url: IMPORT_BACK,
      });
      expect(res.status).toBe(200);
      const form = sessionForm();
      expect(form.get("success_url")).toBe(IMPORT_BACK);
      expect(form.get("cancel_url")).toBe(IMPORT_BACK);
    });

    it("accepts a page on APP_URL's origin or the website's root, and keeps a literal {CHECKOUT_SESSION_ID}", async () => {
      const o = await seed();
      const success = `${SITE}/upgrade/success?session_id={CHECKOUT_SESSION_ID}`;
      expect((await post("/api/billing/checkout", o.owner, { success_url: success, cancel_url: `${SITE}/` })).status).toBe(200);
      let form = sessionForm();
      expect(form.get("success_url")).toBe(success);
      expect(form.get("cancel_url")).toBe(`${SITE}/`);

      stripe.length = 0;
      const ownPage = `${APP_URL}/dashboard?upgraded=1`;
      expect((await post("/api/billing/checkout", o.owner, { cancel_url: ownPage })).status).toBe(200);
      form = sessionForm();
      expect(form.get("cancel_url")).toBe(ownPage);
    });

    it("uses the server's own pages when none are sent, with the literal {CHECKOUT_SESSION_ID} for Stripe to fill", async () => {
      const o = await seed();
      expect((await post("/api/billing/checkout", o.owner, { plan: "pro" })).status).toBe(200);
      const form = sessionForm();
      expect(form.get("success_url")).toBe(`${APP_URL}/upgrade/success?session_id={CHECKOUT_SESSION_ID}`);
      expect(form.get("cancel_url")).toBe(`${APP_URL}/pricing?upgrade=cancelled`);
    });

    it("the portal forwards an allowed return_url, and defaults to the dashboard", async () => {
      const o = await seed({ customer: true });
      expect(await post("/api/billing/portal", o.owner, { return_url: IMPORT_BACK })).toEqual({
        status: 200,
        body: { url: "https://billing.stripe.test/bps_floor" },
      });
      expect(await post("/api/billing/portal", o.owner, {})).toMatchObject({ status: 200 });
      const portals = stripe.filter((s) => s.path === "/v1/billing_portal/sessions");
      expect(portals.map((p) => p.form.get("return_url"))).toEqual([IMPORT_BACK, `${APP_URL}/dashboard`]);
    });

    it("the website's import address on an account with no email is a missing_email, not a refused address", async () => {
      const o = await seed({ email: null });
      expect(
        await post("/api/billing/checkout", o.owner, { plan: "pro", success_url: IMPORT_BACK, cancel_url: IMPORT_BACK }),
      ).toMatchObject({ status: 400, body: { error: "missing_email" } });
      expect(stripe).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  describe("the body, the plan and the seat count", () => {
    it("a body that is not a JSON object is invalid_body, before Stripe", async () => {
      const o = await seed({ customer: true });
      for (const raw of ["{", "[]", '"pro"', "null", "plan=pro"]) {
        expect(await post("/api/billing/checkout", o.owner, raw), raw).toMatchObject({
          status: 400,
          body: { error: "invalid_body" },
        });
        expect(await post("/api/billing/portal", o.owner, raw), raw).toMatchObject({
          status: 400,
          body: { error: "invalid_body" },
        });
      }
      expect(stripe).toEqual([]);
    });

    it("an unknown plan is invalid_plan, not Pro", async () => {
      const o = await seed();
      for (const plan of ["bogus", "Pro", "enterprise", null, 1]) {
        expect(await post("/api/billing/checkout", o.owner, { plan }), String(plan)).toMatchObject({
          status: 400,
          body: { error: "invalid_plan" },
        });
      }
      expect(stripe).toEqual([]);
    });

    it("no plan means Pro, with an empty object, an empty body or no body at all", async () => {
      for (const body of [{}, "", undefined]) {
        const o = await seed();
        stripe.length = 0;
        const res = await post("/api/billing/checkout", o.owner, body);
        expect(res.status, JSON.stringify(body)).toBe(200);
        expect(res.body).toMatchObject({ plan: "pro", quantity: 1 });
        expect(sessionForm().get("line_items[0][price]")).toBe(PRICE.pro);
      }
    });

    it("Pro and Student are one seat: a quantity of 3 sends Stripe 1, with no seat picker", async () => {
      const o = await seed({ student: true });
      for (const plan of ["pro", "student"] as const) {
        stripe.length = 0;
        const res = await post("/api/billing/checkout", o.owner, { plan, quantity: 3 });
        expect(res.status, plan).toBe(200);
        expect(res.body).toMatchObject({ plan, quantity: 1 });
        const form = sessionForm();
        expect(form.get("line_items[0][price]")).toBe(plan === "pro" ? PRICE.pro : PRICE.student);
        expect(form.get("line_items[0][quantity]")).toBe("1");
        expect(form.get("line_items[0][adjustable_quantity][enabled]")).toBeNull();
      }
    });

    it("Team: absent or 1 becomes the two-seat minimum, 5 stays 5, and the picker keeps the floor", async () => {
      for (const [sent, expected] of [[undefined, 2], [1, 2], [5, 5]] as const) {
        const o = await seed();
        stripe.length = 0;
        const res = await post("/api/billing/checkout", o.owner, { plan: "team", quantity: sent });
        expect(res.status, String(sent)).toBe(200);
        expect(res.body).toMatchObject({ plan: "team", quantity: expected });
        const form = sessionForm();
        expect(form.get("line_items[0][price]")).toBe(PRICE.team);
        expect(form.get("line_items[0][quantity]")).toBe(String(expected));
        expect(form.get("line_items[0][adjustable_quantity][minimum]")).toBe("2");
      }
    });

    it("Team: 2.5, '5', 0, -1 and 1000 are invalid_quantity, before Stripe", async () => {
      const o = await seed();
      for (const quantity of [2.5, "5", 0, -1, 1000]) {
        expect(await post("/api/billing/checkout", o.owner, { plan: "team", quantity }), String(quantity)).toMatchObject({
          status: 400,
          body: { error: "invalid_quantity" },
        });
      }
      expect(stripe).toEqual([]);
      expect(await customerOf(o.org)).toBeNull();
    });

    it("an unverified Student is sent to the dashboard's Student section, before Stripe", async () => {
      const o = await seed();
      const res = await post("/api/billing/checkout", o.owner, { plan: "student" });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "student_not_verified" });
      expect(res.body.message).toContain(`${APP_URL}/dashboard#student`);
      expect(stripe).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  describe("manage_subscription", () => {
    it("a read-only key cannot upgrade or open the portal, writes no billing audit row, and can still read the status", async () => {
      const o = await seed({ customer: true });
      for (const action of ["upgrade", "portal"]) {
        const res = await tool(o.reader, { action, plan: "pro" });
        expect(res.isError, action).toBe(true);
        expect(res.body, action).toMatchObject({ error: "insufficient_scope", required: "write" });
      }
      expect(stripe).toEqual([]);
      expect(await billingAudit(o.org)).toEqual([]);

      const status = await tool(o.reader, { action: "status" });
      expect(status.isError).toBe(false);
      expect(status.body).toMatchObject({ tier: "free", upgrade_available: true, payment_paused_tier: null });
    });

    it("a Team member is refused upgrade and portal, as before", async () => {
      const o = await seed({ customer: true });
      for (const action of ["upgrade", "portal"]) {
        const res = await tool(o.member, { action });
        expect(res.isError, action).toBe(true);
        expect(res.body).toEqual({ error: "forbidden", message: BILLING_MEMBER_REFUSAL });
      }
      expect(stripe).toEqual([]);
    });

    it("a connected app is never given the tool", async () => {
      const o = await seed({ customer: true });
      const res = await tool(o.connector, { action: "portal" });
      expect(res.isError).toBe(true);
      expect(res.raw).toMatch(/Tool manage_subscription not found/);
      expect(stripe).toEqual([]);
    });

    it("Pro with quantity 3 is sold as one seat", async () => {
      const o = await seed();
      const res = await tool(o.owner, { action: "upgrade", plan: "pro", quantity: 3 });
      expect(res.isError, res.raw).toBe(false);
      const form = sessionForm();
      expect(form.get("line_items[0][price]")).toBe(PRICE.pro);
      expect(form.get("line_items[0][quantity]")).toBe("1");
      expect(await billingAudit(o.org)).toEqual(["subscription.checkout"]);
    });

    it("a Team quantity that is not a whole number from 1 to 999 is an input error, before Stripe", async () => {
      const o = await seed();
      for (const quantity of [2.5, 0, 1000]) {
        const res = await tool(o.owner, { action: "upgrade", plan: "team", quantity });
        expect(res.isError, String(quantity)).toBe(true);
        expect(res.raw, String(quantity)).toMatch(/Input validation error.*quantity/);
      }
      expect(stripe).toEqual([]);
      expect(await customerOf(o.org)).toBeNull();
    });

    it("Team with a whole quantity goes through, raised to the minimum", async () => {
      const o = await seed();
      const res = await tool(o.owner, { action: "upgrade", plan: "team", quantity: 1 });
      expect(res.isError, res.raw).toBe(false);
      expect(sessionForm().get("line_items[0][quantity]")).toBe("2");
    });

    it("a paused plan is not offered an upgrade, and says why; a plain Free account is", async () => {
      const paused = await seed({ pausedTier: "pro" });
      const status = await tool(paused.owner, { action: "status" });
      expect(status.isError).toBe(false);
      expect(status.body).toMatchObject({ tier: "free", upgrade_available: false, payment_paused_tier: "pro" });
      expect(status.body.message).toMatch(/Pro plan is paused/);
      expect(status.body.message).toMatch(/portal/);

      const free = await seed();
      const plain = await tool(free.owner, { action: "status" });
      expect(plain.body).toMatchObject({ tier: "free", upgrade_available: true, payment_paused_tier: null });
      expect(plain.body).not.toHaveProperty("message");
      expect(stripe).toEqual([]);
    });
  });
});
