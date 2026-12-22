/**
 * OAuth hardening regressions (engram#447, #453). Refresh token reuse (#442,
 * #446) is tested against real SQLite, in oauth-token-exchange.d1.test.ts.
 *
 * Each test states the attack it pins. The mock D1 is sequential, so a true
 * concurrent race cannot be reproduced; the race's observable precondition
 * (a stale read that no longer sees the write) is simulated instead.
 */
import { describe, it, expect } from "vitest";
import app from "../index.js";
import { exchangeAuthorizationCode, type NewTokenPair } from "@getengram/db";
import { normalizeClientName } from "../oauth/router.js";
import { createOAuthD1, createOAuthEnv, signSupabaseJwt, pkcePair } from "./oauth-helpers.js";

const REDIRECT = "https://chatgpt.com/connector/callback";

type Env = ReturnType<typeof createOAuthEnv>;
type Tables = Record<string, Array<Record<string, unknown>>>;
const tablesOf = (db: D1Database) => (db as unknown as { _tables: Tables })._tables;

function form(fields: Record<string, string>): Request {
  return new Request("http://mcp.test/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

function registerReq(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://mcp.test/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function registerClient(env: Env, name: unknown = "ChatGPT"): Promise<string> {
  const res = await app.fetch(registerReq({ client_name: name, redirect_uris: [REDIRECT] }), env);
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function getAuthCode(env: Env, clientId: string, challenge: string): Promise<string> {
  const approve = await app.fetch(
    new Request("http://mcp.test/oauth/authorize/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        supabase_token: await signSupabaseJwt("alice@example.com"),
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        scope: "engram:read engram:write",
        state: "xyz",
        approved: true,
      }),
    }),
    env,
  );
  expect(approve.status).toBe(200);
  const { redirect } = (await approve.json()) as { redirect: string };
  return new URL(redirect).searchParams.get("code") as string;
}

const newPair = (n: number): NewTokenPair => ({
  accessHash: `at_${n}`,
  accessExpiresAt: "2999-01-01 00:00:00",
  refreshHash: `rt_${n}`,
  refreshExpiresAt: "2999-01-01 00:00:00",
});

// ---------------------------------------------------------------------------
// #453 — authorization-code redemption is atomic
// ---------------------------------------------------------------------------
describe("authorization code: conditional consume (#453)", () => {
  it("exchangeAuthorizationCode stores a pair the first time and none after", async () => {
    const db = createOAuthD1();
    await db
      .prepare(
        "INSERT INTO oauth_authorization_codes (code_hash, client_id, organization_id, redirect_uri, code_challenge, code_challenge_method, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind("h1", "c1", "org", REDIRECT, "chal", "S256", "engram:read", "2999-01-01 00:00:00")
      .run();
    expect(await exchangeAuthorizationCode(db, "h1", newPair(1))).toBe(true);
    expect(await exchangeAuthorizationCode(db, "h1", newPair(2))).toBe(false);
    expect(await exchangeAuthorizationCode(db, "never-issued", newPair(3))).toBe(false);
    expect(tablesOf(db).oauth_access_tokens.map((r) => r.token_hash)).toEqual(["at_1"]);
    expect(tablesOf(db).oauth_refresh_tokens.map((r) => r.token_hash)).toEqual(["rt_1"]);
  });

  it("a stale read cannot double-spend a code: the UPDATE is the lock", async () => {
    const db = createOAuthD1();
    const env = createOAuthEnv(db);
    const clientId = await registerClient(env);
    const { verifier, challenge } = await pkcePair();
    const code = await getAuthCode(env, clientId, challenge);

    // Simulate the race's precondition: the second request's SELECT ran
    // before the first request's UPDATE landed, so it still sees the code as
    // unconsumed. Strip the predicate from the read; the write keeps it.
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) =>
      realPrepare(
        /^\s*SELECT[\s\S]*FROM oauth_authorization_codes/i.test(sql)
          ? sql.replace(/AND consumed_at IS NULL/i, "")
          : sql,
      );

    const fields = { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier };
    expect((await app.fetch(form(fields), env)).status).toBe(200);

    const second = await app.fetch(form(fields), env);
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error: string }).error).toBe("invalid_grant");

    // Exactly one token pair exists for this client.
    const t = tablesOf(db);
    expect(t.oauth_access_tokens.filter((r) => r.client_id === clientId)).toHaveLength(1);
    expect(t.oauth_refresh_tokens.filter((r) => r.client_id === clientId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// #447 — registration is bounded and client_name is display-safe
// ---------------------------------------------------------------------------
describe("dynamic client registration (#447)", () => {
  it("throttles registrations per client IP", async () => {
    const env = createOAuthEnv(createOAuthD1());
    const ip = { "CF-Connecting-IP": "203.0.113.47" };
    for (let i = 0; i < 30; i++) {
      const res = await app.fetch(registerReq({ client_name: `App ${i}`, redirect_uris: [REDIRECT] }, ip), env);
      expect(res.status, `registration #${i + 1}`).toBe(201);
    }
    const blocked = await app.fetch(registerReq({ client_name: "App 31", redirect_uris: [REDIRECT] }, ip), env);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
    expect(((await blocked.json()) as { error: string }).error).toBe("rate_limited");

    // Another address is unaffected, and so is a non-Cloudflare path (no IP).
    const other = await app.fetch(
      registerReq({ client_name: "Elsewhere", redirect_uris: [REDIRECT] }, { "CF-Connecting-IP": "198.51.100.8" }),
      env,
    );
    expect(other.status).toBe(201);
    expect((await app.fetch(registerReq({ client_name: "Dev", redirect_uris: [REDIRECT] }), env)).status).toBe(201);
  });

  it("normalizeClientName strips invisible characters, collapses whitespace, caps length", () => {
    expect(normalizeClientName("  Chat​GPT‮ \t ")).toBe("ChatGPT");
    expect(normalizeClientName("Claude\n\n   Desktop")).toBe("Claude Desktop");
    expect(normalizeClientName("​​   ")).toBeNull();
    expect(normalizeClientName("")).toBeNull();
    expect(normalizeClientName(42)).toBeNull();
    expect(normalizeClientName(undefined)).toBeNull();
    expect(normalizeClientName("x".repeat(500))).toHaveLength(64);
    expect(normalizeClientName("ChatGPT")).toBe("ChatGPT");
  });

  it("stores and echoes the normalized name, and the consent hand-off carries it", async () => {
    const db = createOAuthD1();
    const env = createOAuthEnv(db);
    const res = await app.fetch(registerReq({ client_name: "  Chat​GPT  ", redirect_uris: [REDIRECT] }), env);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { client_id: string; client_name?: string };
    expect(body.client_name).toBe("ChatGPT");
    expect(tablesOf(db).oauth_clients.find((r) => r.id === body.client_id)?.client_name).toBe("ChatGPT");

    const auth = await app.fetch(
      new Request(
        `http://mcp.test/oauth/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=abc&code_challenge_method=S256&state=s`,
      ),
      env,
    );
    expect(auth.status).toBe(302);
    const consent = new URL(auth.headers.get("Location") as string);
    expect(consent.searchParams.get("client_name")).toBe("ChatGPT");
  });

  it("an all-invisible name is dropped so the consent screen shows the fallback", async () => {
    const db = createOAuthD1();
    const env = createOAuthEnv(db);
    const res = await app.fetch(registerReq({ client_name: "​⁠ ", redirect_uris: [REDIRECT] }), env);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { client_id: string; client_name?: string };
    expect(body.client_name).toBeUndefined();
    const auth = await app.fetch(
      new Request(
        `http://mcp.test/oauth/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=abc&code_challenge_method=S256`,
      ),
      env,
    );
    expect(new URL(auth.headers.get("Location") as string).searchParams.get("client_name")).toBe("An application");
  });
});
