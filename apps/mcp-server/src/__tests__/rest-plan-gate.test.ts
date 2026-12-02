import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import {
  restApiPlanGate,
  createdAtMs,
  FIRST_PARTY_HEADER,
  REST_API_PAID_SINCE,
} from "../middleware/rest-plan.js";
import { firstPartyToken } from "../services/secrets.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

const BEFORE = "2026-11-02 10:00:00";
const AFTER = "2027-01-15T09:30:00.000Z";

/** A database that knows one thing: when the account was created. */
function envFor(createdAt: string | null | "missing" | "broken", more: Partial<Env> = {}): Env {
  const first = async () => {
    if (createdAt === "broken") throw new Error("D1 unavailable");
    return createdAt === "missing" ? null : { id: "org_a", created_at: createdAt };
  };
  return {
    DB: { prepare: () => ({ bind: () => ({ first }) }) },
    ADMIN_SECRET: "admin-secret-for-tests",
    ...more,
  } as unknown as Env;
}

function app(tier: string, isAdmin = false) {
  const a = new Hono<HonoEnv>();
  a.use("*", async (c, next) => {
    c.set("auth", {
      organizationId: "org_a",
      apiKeyId: "key_test",
      scopes: ["read", "write", "search", "delete"],
      tier: tier as AuthContext["tier"],
      isAdmin,
    });
    await next();
  });
  a.use("/api/v1/*", restApiPlanGate);
  a.get("/api/v1/conversations", (c) => c.json({ ok: true }));
  return a;
}

const get = (a: Hono<HonoEnv>, env: Env, headers: Record<string, string> = {}) =>
  a.request("/api/v1/conversations", { headers }, env);

describe("REST API is a paid-plan feature", () => {
  it("refuses a Free account created after the change, and says how to get it", async () => {
    const res = await get(app("free"), envFor(AFTER));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string; upgrade_url: string };
    expect(body.error).toBe("plan_required");
    expect(body.message).toContain("command-line tool");
    expect(body.upgrade_url).toBe("https://getengram.app/pricing");
  });

  it("lets every paid plan through without looking the account up", async () => {
    for (const tier of ["pro", "student", "team", "enterprise"]) {
      expect((await get(app(tier), envFor("broken"))).status).toBe(200);
    }
  });

  it("lets the admin through", async () => {
    expect((await get(app("free", true), envFor(AFTER))).status).toBe(200);
  });

  it("keeps the API for a Free account that had it before the change", async () => {
    expect((await get(app("free"), envFor(BEFORE))).status).toBe(200);
    expect((await get(app("free"), envFor("2026-12-02T23:59:59Z"))).status).toBe(200);
    expect((await get(app("free"), envFor("2026-12-03 00:00:00"))).status).toBe(403);
  });

  it("does not take the API away when the account can't be read", async () => {
    expect((await get(app("free"), envFor("broken"))).status).toBe(200);
    expect((await get(app("free"), envFor("missing"))).status).toBe(200);
    expect((await get(app("free"), envFor("not a date"))).status).toBe(200);
  });

  it("lets the website's server act for a new Free account", async () => {
    const env = envFor(AFTER);
    const token = (await firstPartyToken(env))!;
    // engram-web derives the same value (its first-party.test.ts pins it too).
    expect(token).toBe("0ed1089e19037f3757031969ec0fdd8f538d969c42a747e7f6490c429392b058");
    expect(token).not.toContain(env.ADMIN_SECRET);
    expect((await get(app("free"), env, { [FIRST_PARTY_HEADER]: token })).status).toBe(200);
    expect((await get(app("free"), env, { [FIRST_PARTY_HEADER]: "guess" })).status).toBe(403);
    expect((await get(app("free"), env, { [FIRST_PARTY_HEADER]: env.ADMIN_SECRET })).status).toBe(403);
  });

  it("uses FIRST_PARTY_REST_SECRET once it is set, and nothing when no secret is", async () => {
    const env = envFor(AFTER, { FIRST_PARTY_REST_SECRET: "its-own-secret" });
    expect(await firstPartyToken(env)).toBe("its-own-secret");
    expect((await get(app("free"), env, { [FIRST_PARTY_HEADER]: "its-own-secret" })).status).toBe(200);
    const none = envFor(AFTER, { ADMIN_SECRET: "" });
    expect(await firstPartyToken(none)).toBeNull();
    expect((await get(app("free"), none, { [FIRST_PARTY_HEADER]: "" })).status).toBe(403);
  });
});

describe("createdAtMs", () => {
  it("reads SQLite's UTC form and ISO alike", () => {
    expect(createdAtMs("2026-12-03 00:00:00")).toBe(REST_API_PAID_SINCE);
    expect(createdAtMs("2026-12-03T00:00:00.000Z")).toBe(REST_API_PAID_SINCE);
    expect(createdAtMs("2026-12-03T01:00:00+01:00")).toBe(REST_API_PAID_SINCE);
  });
  it("is NaN for anything else", () => {
    for (const v of [null, undefined, "", 5, "soon"]) expect(Number.isNaN(createdAtMs(v))).toBe(true);
  });
});
