import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import { getApiKeyWithOrg, insertApiKey } from "@getengram/db";
import app from "../index.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * Removing a Team member, minting keys and accepting invites while another
 * request is in flight (engram#898), through the whole app on real SQLite.
 *
 * A key with no seat is the organization owner's. Removal used to revoke a
 * seat's keys and then delete the seat as two requests, so a key the member
 * minted between them survived the revoke and had its seat blanked by the
 * delete: an owner key. Accepting an invite had the same shape against the
 * owner cancelling it.
 *
 * Each test holds one request at a chosen statement or batch (the "door"),
 * runs another request to completion in that gap, then lets the first one
 * go on.
 */

const WORKER = "https://mcp.example.test";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const JWT_SECRET = "jwt-secret-seat-race";
const ADMIN = "admin-secret-seat-race";

const OWNER_KEY = `engram_sk_live_${"o".repeat(32)}`;
const MEMBER_KEY = `engram_sk_live_${"m".repeat(32)}`;
const OTHER_OWNER_KEY = `engram_sk_live_${"z".repeat(32)}`;
const INVITE_TOKEN = `inv_${"1".repeat(48)}`;
const INVITED = "invitee@example.test";

async function signJwt(payload: Record<string, unknown>): Promise<string> {
  const enc = new TextEncoder();
  const b64 = (b: ArrayBuffer | Uint8Array) => {
    const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
    let s = "";
    for (const x of bytes) s += String.fromCharCode(x);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const header = b64(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", enc.encode(JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${header}.${body}`));
  return `${header}.${body}.${b64(sig)}`;
}

/** A signed-in session for `email`, as the website forwards it to /invites/accept. */
const session = (email: string) =>
  signJwt({ sub: `sub_${email}`, email, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 });

const SQL = Symbol("sql");

/** A statement that carries its SQL, and runs `before` ahead of any terminal call. */
function tagged(stmt: D1PreparedStatement, sql: string, before: (sql: string[]) => Promise<void>): D1PreparedStatement {
  return new Proxy(stmt, {
    get(target, prop) {
      if (prop === SQL) return sql;
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop === "bind") return (...args: unknown[]) => tagged(value.apply(target, args), sql, before);
      if (prop === "first" || prop === "all" || prop === "raw" || prop === "run") {
        return async (...args: unknown[]) => {
          await before([sql]);
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

const sqlOf = (stmts: D1PreparedStatement[]) =>
  stmts.map((s) => String((s as unknown as Record<symbol, unknown>)[SQL] ?? ""));

/**
 * The database as one request sees it, with a door on the first statement or
 * batch whose SQL matches: it waits there, after saying it arrived, until the
 * test opens the door. Everything else goes straight through.
 */
function withDoor(db: D1Database, match: RegExp) {
  let arrived!: () => void;
  let open!: () => void;
  const arrival = new Promise<void>((r) => (arrived = r));
  const door = new Promise<void>((r) => (open = r));
  let armed = true;
  const wait = async (sql: string[]) => {
    if (armed && sql.some((s) => match.test(s))) {
      armed = false;
      arrived();
      await door;
    }
  };
  const gated = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => tagged(target.prepare(sql), sql, wait);
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          await wait(sqlOf(stmts));
          return target.batch(stmts);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: gated, arrival, open };
}

/**
 * The database as one request sees it, where the first batch whose SQL
 * matches fails with a lost connection: after it committed (`committed`), or
 * before it ran.
 */
function losingBatch(db: D1Database, match: RegExp, when: "committed" | "before") {
  let armed = true;
  const pass = async () => {};
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => tagged(target.prepare(sql), sql, pass);
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const hit = armed && sqlOf(stmts).some((s) => match.test(s));
          if (hit) armed = false;
          if (hit && when === "before") throw new Error("D1_ERROR: Network connection lost.");
          const results = await target.batch(stmts);
          if (hit) throw new Error("D1_ERROR: Network connection lost.");
          return results;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("Seat removal, key minting and invite acceptance under concurrent requests (engram#898), against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "seat-removal-race" },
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
    await db.batch([
      db.prepare(
        "INSERT INTO organizations (id, name, email, tier, seat_limit) VALUES ('org_team', 'Team', 'owner@example.test', 'team', 5)",
      ),
      db.prepare(
        "INSERT INTO organizations (id, name, email, tier, seat_limit) VALUES ('org_other', 'Other', 'other@example.test', 'team', 5)",
      ),
      db.prepare(
        "INSERT INTO seats (id, organization_id, email, role, accepted_at) VALUES ('seat_member', 'org_team', 'member@example.test', 'member', datetime('now'))",
      ),
      db
        .prepare(
          "INSERT INTO seats (id, organization_id, email, role, invite_token_hash) VALUES ('seat_invited', 'org_team', ?, 'member', ?)",
        )
        .bind(INVITED, await hashApiKey(INVITE_TOKEN)),
      db.prepare("INSERT INTO seats (id, organization_id, email, role) VALUES ('seat_other', 'org_other', 'o@example.test', 'member')"),
    ]);
    const all = "read,write,search,delete";
    await insertApiKey(db, "key_owner", "org_team", await hashApiKey(OWNER_KEY), "eng_o", "Default", all, null);
    await insertApiKey(db, "key_member", "org_team", await hashApiKey(MEMBER_KEY), "eng_m", "Seat", all, "seat_member");
    await insertApiKey(db, "key_other", "org_other", await hashApiKey(OTHER_OWNER_KEY), "eng_z", "Default", all, null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const envFor = (database: D1Database) =>
    ({
      ...createMockEnv(database),
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_ANON_KEY: "anon",
      SUPABASE_JWT_SECRET: JWT_SECRET,
      ADMIN_SECRET: ADMIN,
    }) as unknown as Env;

  async function call(database: D1Database, method: string, path: string, bearer: string | null, body?: unknown) {
    const res = await app.fetch(
      new Request(`${WORKER}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      envFor(database),
      ctx,
    );
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { text };
    }
    return { status: res.status, body: json };
  }

  /** Who a raw key authenticates as: null (refused), "owner", or its seat. */
  async function whoIs(raw: string): Promise<string | null> {
    const row = await getApiKeyWithOrg(db, await hashApiKey(raw));
    if (!row) return null;
    return row.seat_id ?? "owner";
  }

  const keyRow = (id: string) =>
    db
      .prepare("SELECT seat_id, minted_seat_id, revoked_at FROM api_keys WHERE id = ?")
      .bind(id)
      .first<{ seat_id: string | null; minted_seat_id: string | null; revoked_at: string | null }>();

  /** Live keys in the team org that have no seat: only the owner's may. */
  const liveSeatless = async () =>
    (
      await db
        .prepare("SELECT id FROM api_keys WHERE organization_id = 'org_team' AND seat_id IS NULL AND revoked_at IS NULL ORDER BY id")
        .all<{ id: string }>()
    ).results.map((r) => r.id);

  const keysMadeFor = async (seat: string) =>
    (
      await db
        .prepare("SELECT id, revoked_at FROM api_keys WHERE minted_seat_id = ? ORDER BY created_at")
        .bind(seat)
        .all<{ id: string; revoked_at: string | null }>()
    ).results;

  const keyCount = async () => (await db.prepare("SELECT COUNT(*) AS n FROM api_keys").first<number>("n")) ?? 0;

  describe("removing a member", () => {
    it("holds the removal at its delete while the member mints: none of it has run, and the new key ends revoked", async () => {
      const member = withDoor(db, /INSERT INTO api_keys/);
      const owner = withDoor(db, /DELETE FROM seats/);

      // The member's mint has authenticated and waits at its insert.
      const minting = call(member.db, "POST", "/api/keys", MEMBER_KEY, { name: "laptop" });
      await member.arrival;
      // The owner's removal waits at its delete.
      const removing = call(owner.db, "DELETE", "/api/seats/seat_member", OWNER_KEY);
      await owner.arrival;
      // Revoke and delete are one transaction: held at the delete, the
      // removal has revoked nothing yet.
      expect((await keyRow("key_member"))?.revoked_at).toBeNull();

      // The mint goes through while the seat is still there.
      member.open();
      const minted = await minting;
      expect(minted.status).toBe(201);
      const newKey = String(minted.body.key);
      expect(await whoIs(newKey)).toBe("seat_member");

      // The removal finishes and takes the new key with it.
      owner.open();
      expect((await removing).status).toBe(200);
      expect(await whoIs(newKey)).toBeNull();
      expect(await whoIs(MEMBER_KEY)).toBeNull();
      expect(await liveSeatless()).toEqual(["key_owner"]);
      expect((await keysMadeFor("seat_member")).map((k) => k.revoked_at !== null)).toEqual([true, true]);
    });

    it("refuses a mint held across a whole removal with 401, and makes nothing", async () => {
      const member = withDoor(db, /INSERT INTO api_keys/);
      const minting = call(member.db, "POST", "/api/keys", MEMBER_KEY, { name: "laptop" });
      await member.arrival;
      expect((await call(db, "DELETE", "/api/seats/seat_member", OWNER_KEY)).status).toBe(200);
      member.open();
      const res = await minting;
      expect(res).toEqual({ status: 401, body: { error: "Invalid API key" } });
      expect(await keyCount()).toBe(3);
      expect(await liveSeatless()).toEqual(["key_owner"]);
      expect(await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'key.create'").first("n")).toBe(0);
    });

    it("refuses an owner's mint whose own key was revoked while it was in flight", async () => {
      const owner = withDoor(db, /INSERT INTO api_keys/);
      const minting = call(owner.db, "POST", "/api/keys", OWNER_KEY, { name: "ci" });
      await owner.arrival;
      await db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE id = 'key_owner'").run();
      owner.open();
      expect((await minting).status).toBe(401);
      expect(await keyCount()).toBe(3);
    });

    it("revokes every key the member made and leaves the owner's; another org's owner and an unknown seat get 404", async () => {
      const minted = await call(db, "POST", "/api/keys", MEMBER_KEY, { name: "laptop" });
      expect(minted.status).toBe(201);
      const second = String(minted.body.key);

      expect(await call(db, "DELETE", "/api/seats/seat_member", OTHER_OWNER_KEY)).toEqual({
        status: 404,
        body: { error: "seat_not_found" },
      });
      expect(await whoIs(MEMBER_KEY)).toBe("seat_member");
      expect((await call(db, "DELETE", "/api/seats/seat_nobody", OWNER_KEY)).status).toBe(404);

      expect(await call(db, "DELETE", "/api/seats/seat_member", OWNER_KEY)).toEqual({ status: 200, body: { removed: true } });
      expect((await call(db, "GET", "/api/keys", MEMBER_KEY)).status).toBe(401);
      expect((await call(db, "GET", "/api/keys", second)).status).toBe(401);
      expect((await call(db, "GET", "/api/keys", OWNER_KEY)).status).toBe(200);
      expect((await call(db, "DELETE", "/api/seats/seat_member", OWNER_KEY)).status).toBe(404);

      // Support sees whose keys they were.
      const listed = await call(db, "GET", "/admin/users/org_team/keys", ADMIN);
      const keys = listed.body.keys as Array<{ id: string; seat_id: string | null; minted_seat_id: string | null; revoked_at: string | null }>;
      const members = keys.filter((k) => k.minted_seat_id === "seat_member");
      expect(members).toHaveLength(2);
      expect(members.every((k) => k.seat_id === null && k.revoked_at !== null)).toBe(true);
    });

    it("binds a member's new key to their seat, and the owner's to none (moved from rbac-floor.test.ts)", async () => {
      const member = await call(db, "POST", "/api/keys", MEMBER_KEY, { name: "laptop" });
      expect(member.status).toBe(201);
      expect(await keyRow(String(member.body.id))).toMatchObject({ seat_id: "seat_member", minted_seat_id: "seat_member" });
      const owner = await call(db, "POST", "/api/keys", OWNER_KEY, {});
      expect(owner.status).toBe(201);
      expect(await keyRow(String(owner.body.id))).toMatchObject({ seat_id: null, minted_seat_id: null });
      const created = await db
        .prepare("SELECT metadata FROM audit_log WHERE action = 'key.create' AND resource_id = ?")
        .bind(member.body.id)
        .first<string>("metadata");
      expect(JSON.parse(created ?? "{}")).toMatchObject({ seat_id: "seat_member" });
    });
  });

  describe("accepting an invite", () => {
    it("mints one key bound to the seat and keeps the link, which then answers 'already used'", async () => {
      const res = await call(db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      expect(res.status).toBe(200);
      expect(await whoIs(String(res.body.api_key))).toBe("seat_invited");
      const seat = await db
        .prepare("SELECT email, accepted_at, invite_token_hash FROM seats WHERE id = 'seat_invited'")
        .first<{ email: string; accepted_at: string | null; invite_token_hash: string | null }>();
      expect(seat?.accepted_at).not.toBeNull();
      expect(seat).toMatchObject({ email: INVITED, invite_token_hash: await hashApiKey(INVITE_TOKEN) });

      const again = await call(db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      expect(again).toEqual({ status: 409, body: { error: "already_accepted" } });
      // The used link says only that it was used: it may have been forwarded.
      const preview = await call(db, "GET", `/invites/${INVITE_TOKEN}`, null);
      expect(preview).toEqual({ status: 200, body: { accepted: true, expired: false } });
    });

    it("an invite cancelled while it is being accepted: 404, and no key", async () => {
      const invitee = withDoor(db, /INSERT INTO api_keys/);
      const accepting = call(invitee.db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      await invitee.arrival;
      expect((await call(db, "DELETE", "/api/seats/seat_invited", OWNER_KEY)).status).toBe(200);
      invitee.open();
      expect(await accepting).toEqual({ status: 404, body: { error: "invite_not_found" } });
      expect(await keysMadeFor("seat_invited")).toEqual([]);
      expect(await liveSeatless()).toEqual(["key_owner"]);
    });

    it("an organization an operator deletes while the invite is being accepted: 410, and no key", async () => {
      // The operator's delete revokes every key and answers credentials_revoked;
      // an accept already past its organization check must not leave the only
      // live key in a deleted org (found by the #898 review).
      const invitee = withDoor(db, /INSERT INTO api_keys/);
      const accepting = call(invitee.db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      await invitee.arrival;
      expect((await call(db, "DELETE", "/admin/users/org_team", ADMIN)).status).toBe(200);
      invitee.open();
      expect(await accepting).toEqual({ status: 410, body: { error: "organization_gone" } });
      expect(await keysMadeFor("seat_invited")).toEqual([]);
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE organization_id = 'org_team' AND revoked_at IS NULL").first("n"),
      ).toBe(0);
    });

    it("two accepts of one link: one key, and the other gets 409", async () => {
      const first = withDoor(db, /INSERT INTO api_keys/);
      const one = call(first.db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      await first.arrival;
      const two = await call(db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      expect(two.status).toBe(200);
      first.open();
      expect(await one).toEqual({ status: 409, body: { error: "already_accepted" } });
      expect(await keysMadeFor("seat_invited")).toHaveLength(1);
      expect(await whoIs(String(two.body.api_key))).toBe("seat_invited");
    });

    it("a re-send that lands across an accept: 409, and the accepted seat keeps its link", async () => {
      const owner = withDoor(db, /UPDATE seats SET invite_token_hash/);
      const resending = call(owner.db, "POST", "/api/seats/seat_invited/resend", OWNER_KEY);
      await owner.arrival;
      expect((await call(db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN })).status).toBe(200);
      owner.open();
      expect(await resending).toEqual({ status: 409, body: { error: "already_accepted" } });
      expect(await db.prepare("SELECT invite_token_hash FROM seats WHERE id = 'seat_invited'").first("invite_token_hash")).toBe(
        await hashApiKey(INVITE_TOKEN),
      );
    });

    it("an invite that expires while it is being accepted: 410, and no key", async () => {
      const invitee = withDoor(db, /INSERT INTO api_keys/);
      const accepting = call(invitee.db, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      await invitee.arrival;
      await db.prepare("UPDATE seats SET invited_at = datetime('now', '-15 days') WHERE id = 'seat_invited'").run();
      invitee.open();
      expect(await accepting).toEqual({ status: 410, body: { error: "invite_expired" } });
      expect(await keysMadeFor("seat_invited")).toEqual([]);
    });

    it("accepts one of two invites whose addresses differ only in case, without touching either address", async () => {
      // Legacy seats can hold Dup@ and dup@ side by side. Accept used to
      // rewrite the address to the sign-in's spelling, which collided.
      const upper = `inv_${"2".repeat(48)}`;
      const lower = `inv_${"3".repeat(48)}`;
      await db.batch([
        db
          .prepare("INSERT INTO seats (id, organization_id, email, invite_token_hash) VALUES ('seat_upper', 'org_team', 'Dup@example.test', ?)")
          .bind(await hashApiKey(upper)),
        db
          .prepare("INSERT INTO seats (id, organization_id, email, invite_token_hash) VALUES ('seat_lower', 'org_team', 'dup@example.test', ?)")
          .bind(await hashApiKey(lower)),
      ]);
      const res = await call(db, "POST", "/invites/accept", await session("dup@example.test"), { token: upper });
      expect(res.status).toBe(200);
      const seats = (
        await db
          .prepare("SELECT id, email, accepted_at FROM seats WHERE id IN ('seat_upper', 'seat_lower') ORDER BY id")
          .all<{ id: string; email: string; accepted_at: string | null }>()
      ).results;
      expect(seats.map((s) => [s.id, s.email, s.accepted_at !== null])).toEqual([
        ["seat_lower", "dup@example.test", false],
        ["seat_upper", "Dup@example.test", true],
      ]);
    });

    it("a batch that commits but loses its reply still hands the invitee their key", async () => {
      const lossy = losingBatch(db, /INSERT INTO api_keys/, "committed");
      const res = await call(lossy, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      expect(res.status).toBe(200);
      expect(await whoIs(String(res.body.api_key))).toBe("seat_invited");
    });

    it("a batch that fails before it runs is not taken for an acceptance", async () => {
      const lossy = losingBatch(db, /INSERT INTO api_keys/, "before");
      const res = await call(lossy, "POST", "/invites/accept", await session(INVITED), { token: INVITE_TOKEN });
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(await keysMadeFor("seat_invited")).toEqual([]);
      expect(await db.prepare("SELECT accepted_at FROM seats WHERE id = 'seat_invited'").first("accepted_at")).toBeNull();
    });
  });

  describe("the owner's seat changes are audited, with ids and role only", () => {
    it("records invite, re-send, role change and removal, and never an address", async () => {
      const invited = await call(db, "POST", "/api/seats", OWNER_KEY, { email: "new@example.test" });
      expect(invited.status).toBe(201);
      const seatId = String(invited.body.id);
      expect((await call(db, "POST", `/api/seats/${seatId}/resend`, OWNER_KEY)).status).toBe(200);
      expect((await call(db, "PATCH", `/api/seats/${seatId}`, OWNER_KEY, { role: "admin" })).status).toBe(200);
      expect((await call(db, "PATCH", `/api/seats/${seatId}`, OWNER_KEY, { role: "admin" })).status).toBe(200);
      expect((await call(db, "DELETE", `/api/seats/${seatId}`, OWNER_KEY)).status).toBe(200);

      const rows = (
        await db
          .prepare("SELECT action, api_key_id, resource_type, resource_id, metadata FROM audit_log WHERE action LIKE 'seat.%' ORDER BY rowid")
          .all<{ action: string; api_key_id: string; resource_type: string; resource_id: string; metadata: string }>()
      ).results;
      expect(rows.map((r) => r.action)).toEqual(["seat.invited", "seat.invite_resent", "seat.role_changed", "seat.removed"]);
      expect(rows.every((r) => r.api_key_id === "key_owner" && r.resource_type === "seat" && r.resource_id === seatId)).toBe(true);
      expect(JSON.parse(rows[0].metadata)).toEqual({ role: "member" });
      expect(JSON.parse(rows[2].metadata)).toEqual({ from: "member", to: "admin" });
      for (const row of rows) expect(row.metadata, row.action).not.toContain("@");
    });
  });
});
