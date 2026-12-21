import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import app from "../index.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * engram#893, against real SQLite with the real migrations. A Team member's
 * key could take the organization over in three calls: POST /signup/link
 * pointed the org's email at an address the member chose, POST
 * /signup/set-password created a sign-in for that address and recorded it as
 * one of the org's own identities, and POST /signup/login then minted that
 * sign-in a key with no seat, which every route treats as the owner's. Both
 * identity routes now refuse a seat key, as PATCH /api/account has since #441.
 *
 * Driven through the whole app, so each key is looked up by the real query
 * (getApiKeyWithOrg) and a key a member mints for themselves comes from the
 * real POST /api/keys.
 */

const WORKER = "https://mcp.example.test";
const SUPABASE = "https://supabase.example.test";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

const OWNER_KEY = `engram_sk_live_${"o".repeat(32)}`;
const MEMBER_KEY = `engram_sk_live_${"m".repeat(32)}`;
const OWNER_ADDRESS = "owner@example.test";
const MEMBER_ADDRESS = "member@example.test";
/** The address a member would point the organization at. */
const CHOSEN = "chosen@example.test";
const PASSWORD = "a-long-password";

const LINK_REFUSED = { error: "forbidden", message: "Only the organization owner can change the account email." };
const PASSWORD_REFUSED = {
  error: "forbidden",
  message: "Only the organization owner can set the account's sign-in password.",
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("A Team member's key and the organization's sign-in (engram#893), against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;
  /** Every request the worker made to Supabase, as "METHOD path". */
  let supabase: string[];

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "seat-key-takeover" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    await db.batch(
      ["audit_log", "org_identities", "api_keys", "seats", "organizations"].map((t) => db.prepare(`DELETE FROM ${t}`)),
    );
    await db
      .prepare("INSERT INTO organizations (id, name, email, tier, seat_limit) VALUES ('org_team', 'Team', ?, 'team', 5)")
      .bind(OWNER_ADDRESS)
      .run();
    await db
      .prepare(
        "INSERT INTO seats (id, organization_id, email, role, accepted_at) VALUES ('seat_member', 'org_team', ?, 'member', datetime('now'))",
      )
      .bind(MEMBER_ADDRESS)
      .run();
    const key = (id: string, raw: string, seat: string | null) =>
      hashApiKey(raw).then((hash) =>
        db
          .prepare(
            "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id) VALUES (?, 'org_team', ?, ?, ?, 'read,write,search,delete', ?)",
          )
          .bind(id, hash, raw.slice(0, 20), seat ? "Seat" : "Default", seat)
          .run(),
      );
    await key("key_owner", OWNER_KEY, null);
    // What POST /invites/accept mints for a member: every scope, bound to the seat.
    await key("key_member", MEMBER_KEY, "seat_member");

    supabase = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.origin !== SUPABASE) throw new Error(`unexpected request to ${url}`);
        supabase.push(`${init?.method ?? "GET"} ${url.pathname}`);
        // The project auto-confirms: a signup answers with the session itself,
        // and a password grant with any address and password succeeds.
        if (url.pathname === "/auth/v1/signup" || url.pathname === "/auth/v1/token") {
          return json({ access_token: "at", user: { id: "sub_chosen", identities: [{}] } }, 200);
        }
        throw new Error(`unexpected Supabase path ${url.pathname}`);
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const env = () =>
    ({
      ...createMockEnv(db),
      SUPABASE_URL: SUPABASE,
      SUPABASE_ANON_KEY: "anon",
      SUPABASE_JWT_SECRET: "jwt-secret",
    }) as unknown as Env;

  async function call(path: string, key: string | null, body: unknown, method = "POST") {
    const res = await app.fetch(
      new Request(`${WORKER}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(body),
      }),
      env(),
      ctx,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  const orgEmail = async () =>
    (await db.prepare("SELECT email FROM organizations WHERE id = 'org_team'").first<{ email: string }>())?.email;
  const identities = async () =>
    (await db.prepare("SELECT sub, source FROM org_identities WHERE organization_id = 'org_team'").all()).results;
  const audited = async () =>
    (
      await db
        .prepare("SELECT action FROM audit_log WHERE organization_id = 'org_team' ORDER BY rowid")
        .all<{ action: string }>()
    ).results.map((r) => r.action);
  /** Live keys with no seat: what the server treats as the owner's. */
  const ownerKeys = async () =>
    (
      await db
        .prepare("SELECT id FROM api_keys WHERE organization_id = 'org_team' AND seat_id IS NULL AND revoked_at IS NULL")
        .all<{ id: string }>()
    ).results.map((r) => r.id);

  it("a member's key cannot point the organization's email at another address", async () => {
    expect(await call("/signup/link", MEMBER_KEY, { email: CHOSEN })).toEqual({ status: 403, body: LINK_REFUSED });
    expect(await orgEmail()).toBe(OWNER_ADDRESS);
    expect(await audited()).toEqual([]);
  });

  it("a member's key cannot create a sign-in for the organization, and Supabase is never asked", async () => {
    expect(await call("/signup/set-password", MEMBER_KEY, { password: PASSWORD })).toEqual({
      status: 403,
      body: PASSWORD_REFUSED,
    });
    expect(supabase).toEqual([]);
    expect(await identities()).toEqual([]);
    expect(await audited()).toEqual([]);
  });

  it("the three calls of the takeover end with no new key, no new identity and the address unchanged", async () => {
    expect((await call("/signup/link", MEMBER_KEY, { email: CHOSEN })).status).toBe(403);
    expect((await call("/signup/set-password", MEMBER_KEY, { password: PASSWORD })).status).toBe(403);
    // The password grant itself succeeds (autoconfirm), but the address was
    // never the organization's, so there is no account to sign in to.
    expect(await call("/signup/login", null, { email: CHOSEN, password: PASSWORD })).toMatchObject({
      status: 404,
      body: { error: "no_account" },
    });
    expect(await ownerKeys()).toEqual(["key_owner"]);
    expect(await identities()).toEqual([]);
    expect(await orgEmail()).toBe(OWNER_ADDRESS);
  });

  it("a key a member mints for themselves carries the seat and is refused the same way", async () => {
    const minted = await call("/api/keys", MEMBER_KEY, { name: "laptop" });
    expect(minted.status).toBe(201);
    const seat = await db
      .prepare("SELECT seat_id FROM api_keys WHERE id = ?")
      .bind(minted.body.id)
      .first<{ seat_id: string | null }>();
    expect(seat?.seat_id).toBe("seat_member");

    const key = minted.body.key as string;
    expect(await call("/signup/link", key, { email: CHOSEN })).toEqual({ status: 403, body: LINK_REFUSED });
    expect(await call("/signup/set-password", key, { password: PASSWORD })).toEqual({
      status: 403,
      body: PASSWORD_REFUSED,
    });
    expect(await orgEmail()).toBe(OWNER_ADDRESS);
    expect(supabase).toEqual([]);
    expect(await ownerKeys()).toEqual(["key_owner"]);
  });

  it("PATCH /api/account refuses the member's key with the same answer", async () => {
    expect(await call("/api/account", MEMBER_KEY, { email: CHOSEN }, "PATCH")).toEqual({
      status: 403,
      body: LINK_REFUSED,
    });
    expect(await orgEmail()).toBe(OWNER_ADDRESS);
  });

  it("the owner's key still links an address and sets its password, and that sign-in is the organization's", async () => {
    expect(await call("/signup/link", OWNER_KEY, { email: CHOSEN })).toEqual({
      status: 200,
      body: { linked: true, organization_id: "org_team", email: CHOSEN },
    });
    expect(await orgEmail()).toBe(CHOSEN);

    expect(await call("/signup/set-password", OWNER_KEY, { password: PASSWORD })).toMatchObject({
      status: 200,
      body: { ok: true, email: CHOSEN },
    });
    expect(supabase).toEqual(["POST /auth/v1/signup"]);
    expect(await identities()).toEqual([{ sub: "sub_chosen", source: "set-password" }]);
    expect(await audited()).toEqual(["org.email_link", "account.set_password"]);

    // And that sign-in logs in to the organization, as the owner's always has.
    const login = await call("/signup/login", null, { email: CHOSEN, password: PASSWORD });
    expect(login).toMatchObject({ status: 200, body: { organization_id: "org_team" } });
    expect((await ownerKeys()).length).toBe(2);
  });
});
