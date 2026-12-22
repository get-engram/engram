import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import {
  BILLING_CONNECTOR_REFUSAL,
  BILLING_MEMBER_REFUSAL,
  CONNECTOR_OWNER_REFUSAL,
  denyUnlessBillingAuthority,
  denyUnlessOwner,
  type GuardContext,
} from "../routes/guards.js";
import type { Env, AuthContext } from "../types.js";

/**
 * The owner floor and the billing floor (routes/guards.ts).
 *
 * denyUnlessOwner checked only for a seat, and an OAuth connection carries
 * none, so a connected app passed it as if it were the owner. It is now
 * refused first, with its own sentence. Every other caller of the guard
 * already refused connectors before calling it; billing did not.
 */

type Vars = { Bindings: Env; Variables: { auth: AuthContext } };

const OWNER: AuthContext = {
  organizationId: "org_test",
  apiKeyId: "key_owner",
  tier: "free",
  scopes: ["read", "write", "search", "delete"],
  seatId: null,
};
const MEMBER: AuthContext = { ...OWNER, apiKeyId: "key_member", seatId: "seat_member" };
// What an `engram:read engram:write` consent maps to: a scope check alone
// would let it through.
const CONNECTOR: AuthContext = { ...OWNER, apiKeyId: "oauth:client_app", scopes: ["read", "search", "write"] };
const READ_ONLY: AuthContext = { ...OWNER, apiKeyId: "key_ro", scopes: ["read", "search"] };
const WRITE_ONLY: AuthContext = { ...OWNER, apiKeyId: "key_wo", scopes: ["write"] };
const ADMIN: AuthContext = {
  organizationId: "admin",
  apiKeyId: "admin",
  tier: "enterprise",
  scopes: ["read", "write", "search", "delete"],
  isAdmin: true,
};

/** Run `guard` as `auth` would meet it, and return what the caller is told. */
async function verdict(auth: AuthContext, guard: (c: GuardContext) => Response | null) {
  const app = new Hono<Vars>();
  app.use("*", async (c, next) => {
    c.set("auth", auth);
    await next();
  });
  app.get("/", (c) => guard(c) ?? c.json({ passed: true }));
  const res = await app.request("/");
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("denyUnlessOwner", () => {
  const owner = (c: GuardContext) => denyUnlessOwner(c, "Only the organization owner can do this.");

  it("refuses a connected app first, with the connector sentence, even holding every scope", async () => {
    for (const auth of [CONNECTOR, { ...CONNECTOR, scopes: OWNER.scopes }]) {
      expect(await verdict(auth, owner)).toEqual({
        status: 403,
        body: { error: "forbidden", message: CONNECTOR_OWNER_REFUSAL },
      });
    }
  });

  it("refuses a Team member's seat key with the route's sentence", async () => {
    expect(await verdict(MEMBER, owner)).toEqual({
      status: 403,
      body: { error: "forbidden", message: "Only the organization owner can do this." },
    });
  });

  it("lets the owner's key and the admin context through", async () => {
    for (const auth of [OWNER, READ_ONLY, { ...OWNER, seatId: undefined }, { ...OWNER, seatId: "" }, ADMIN]) {
      expect(await verdict(auth, owner), auth.apiKeyId).toEqual({ status: 200, body: { passed: true } });
    }
  });

  it("takes the connector sentence as its third argument", async () => {
    const webhooks = (c: GuardContext) =>
      denyUnlessOwner(c, "members", "Webhooks are managed with an Engram API key, not from a connected app.");
    expect(await verdict(CONNECTOR, webhooks)).toEqual({
      status: 403,
      body: { error: "forbidden", message: "Webhooks are managed with an Engram API key, not from a connected app." },
    });
    expect((await verdict(MEMBER, webhooks)).body).toEqual({ error: "forbidden", message: "members" });
  });
});

describe("denyUnlessBillingAuthority", () => {
  it("refuses a connected app, even one holding write", async () => {
    expect(await verdict(CONNECTOR, denyUnlessBillingAuthority)).toEqual({
      status: 403,
      body: { error: "forbidden", message: BILLING_CONNECTOR_REFUSAL },
    });
  });

  it("refuses a Team member, as before", async () => {
    expect(await verdict(MEMBER, denyUnlessBillingAuthority)).toEqual({
      status: 403,
      body: { error: "forbidden", message: BILLING_MEMBER_REFUSAL },
    });
  });

  it("names who is refused before what they lack: a read-only connector or member hears why, not 'needs write'", async () => {
    expect(await verdict({ ...CONNECTOR, scopes: ["read", "search"] }, denyUnlessBillingAuthority)).toEqual({
      status: 403,
      body: { error: "forbidden", message: BILLING_CONNECTOR_REFUSAL },
    });
    expect(await verdict({ ...MEMBER, scopes: ["read", "search"] }, denyUnlessBillingAuthority)).toEqual({
      status: 403,
      body: { error: "forbidden", message: BILLING_MEMBER_REFUSAL },
    });
  });

  it("refuses the owner's read-only key for lacking write", async () => {
    const res = await verdict(READ_ONLY, denyUnlessBillingAuthority);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "insufficient_scope", required: "write" });
  });

  it("lets the owner through with any key that can write, and the admin context", async () => {
    for (const auth of [OWNER, WRITE_ONLY, ADMIN]) {
      expect(await verdict(auth, denyUnlessBillingAuthority), auth.apiKeyId).toEqual({
        status: 200,
        body: { passed: true },
      });
    }
  });
});
