import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { revokeOAuthConnection } from "@getengram/db";
import app from "../index.js";
import { applyAllMigrations } from "./miniflare.js";
import { createOAuthEnv, pkcePair, signSupabaseJwt } from "./oauth-helpers.js";

/**
 * An app that renews its sign-in trades a code or an old token for a new
 * pair. When the database fails halfway, or applies the trade and loses the
 * answer, the app must end up with something that still works. If it holds
 * only a token we count as used, its next try looks like a stolen token being
 * replayed, and the person is disconnected without a word. Run against real
 * SQLite, through the real endpoint.
 */
const REDIRECT = "https://app.example.com/callback";
const TWELVE_HOURS = 12 * 60 * 60;

interface Pair {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

let mf: Miniflare;
let real: D1Database;
let people = 0;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "oauth-token-exchange-test" },
  });
  real = (await mf.getD1Database("DB")) as unknown as D1Database;
  await applyAllMigrations(real);
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

/** The real database, with something happening around each batch. */
function around(hooks: { before?: () => Promise<void>; after?: () => Promise<void> }): D1Database {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          await hooks.before?.();
          const results = await target.batch(stmts);
          await hooks.after?.();
          return results;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const lost = async () => {
  throw new Error("D1_ERROR: Network connection lost.");
};

const envOf = (db: D1Database = real) => createOAuthEnv(db);

const post = (path: string, fields: Record<string, string>, db?: D1Database) =>
  app.fetch(
    new Request(`http://mcp.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    }),
    envOf(db),
  );

const postJson = (path: string, body: unknown) =>
  app.fetch(
    new Request(`http://mcp.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    envOf(),
  );

/** A person about to finish connecting an app: everything up to the exchange. */
async function approved() {
  const registered = await postJson("/oauth/register", { client_name: "App", redirect_uris: [REDIRECT] });
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const { verifier, challenge } = await pkcePair();
  const approve = await postJson("/oauth/authorize/approve", {
    supabase_token: await signSupabaseJwt(`person${++people}@example.com`),
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    scope: "engram:read engram:write",
    state: "s",
    approved: true,
  });
  const { redirect } = (await approve.json()) as { redirect: string };
  const code = new URL(redirect).searchParams.get("code")!;
  const exchange = (db?: D1Database) =>
    post(
      "/oauth/token",
      { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier },
      db,
    );
  return { clientId, exchange };
}

async function connected() {
  const { clientId, exchange } = await approved();
  const res = await exchange();
  expect(res.status).toBe(200);
  const pair = (await res.json()) as Pair;
  const renew = (token: string, db?: D1Database) =>
    post("/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: token }, db);
  return { clientId, pair, renew };
}

/** Whether a request with this token gets past sign-in. */
async function works(accessToken: string): Promise<boolean> {
  const res = await app.fetch(
    new Request("http://mcp.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
    envOf(),
  );
  return res.status !== 401;
}

const tokensOf = async (clientId: string) => {
  const count = (table: string) =>
    real.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE client_id = ?`).bind(clientId).first<number>("n");
  return { access: await count("oauth_access_tokens"), refresh: await count("oauth_refresh_tokens") };
};

/** The write of one kind of token fails, however it is sent. */
async function failing<T>(table: string, run: () => T | Promise<T>): Promise<T> {
  await real
    .prepare(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`)
    .run();
  try {
    return await run();
  } finally {
    await real.prepare("DROP TRIGGER refuse").run();
  }
}

/** Long enough later that a used token counts as stolen. */
const anHourLater = (clientId: string) =>
  real
    .prepare(
      "UPDATE oauth_refresh_tokens SET revoked_at = datetime(revoked_at, '-1 hour') WHERE client_id = ? AND rotated_to IS NOT NULL",
    )
    .bind(clientId)
    .run();

const TABLES = ["oauth_access_tokens", "oauth_refresh_tokens"];

describe("a token exchange the database fails halfway", () => {
  it.each(TABLES)("renewing: the old token still works when %s can't be written", async (table) => {
    const { clientId, pair, renew } = await connected();
    const before = await tokensOf(clientId);

    const failed = await failing(table, () => renew(pair.refresh_token));
    expect(failed.status).toBe(503);
    expect(failed.headers.get("Retry-After")).toBeTruthy();
    expect(await tokensOf(clientId)).toEqual(before);

    await anHourLater(clientId);
    const retried = await renew(pair.refresh_token);
    expect(retried.status).toBe(200);
    const next = (await retried.json()) as Pair;
    expect(await works(next.access_token)).toBe(true);
    expect((await renew(next.refresh_token)).status).toBe(200);
  });

  it.each(TABLES)("renewing after a lost reply: the second chance is not spent when %s can't be written", async (table) => {
    const { pair, renew } = await connected();
    expect((await renew(pair.refresh_token)).status).toBe(200);

    expect((await failing(table, () => renew(pair.refresh_token))).status).toBe(503);
    const retried = await renew(pair.refresh_token);
    expect(retried.status).toBe(200);
    expect(await works(((await retried.json()) as Pair).access_token)).toBe(true);
  });

  it.each(TABLES)("connecting: the code still works when %s can't be written", async (table) => {
    const { clientId, exchange } = await approved();
    expect((await failing(table, () => exchange())).status).toBe(503);
    expect(await tokensOf(clientId)).toEqual({ access: 0, refresh: 0 });

    const retried = await exchange();
    expect(retried.status).toBe(200);
    expect(await works(((await retried.json()) as Pair).access_token)).toBe(true);
    // And only once.
    expect((await exchange()).status).toBe(400);
  });
});

describe("a token exchange whose answer is lost", () => {
  it("gives the app its tokens when the write went through", async () => {
    const answered = around({ after: lost });

    const { exchange } = await approved();
    const first = await exchange(answered);
    expect(first.status).toBe(200);
    expect(await works(((await first.json()) as Pair).access_token)).toBe(true);

    const { clientId, pair, renew } = await connected();
    const renewed = await renew(pair.refresh_token, answered);
    expect(renewed.status).toBe(200);
    const second = (await renewed.json()) as Pair;
    const again = await renew(pair.refresh_token, answered);
    expect(again.status).toBe(200);
    const third = (await again.json()) as Pair;
    for (const { access_token } of [second, third]) expect(await works(access_token)).toBe(true);

    await anHourLater(clientId);
    expect((await renew(second.refresh_token)).status).toBe(200);
    expect((await renew(third.refresh_token)).status).toBe(200);
  });

  it("says to try again when it did not, and leaves the old token working", async () => {
    const { clientId, pair, renew } = await connected();
    const before = await tokensOf(clientId);
    const failed = await renew(pair.refresh_token, around({ before: lost }));
    expect(failed.status).toBe(503);
    expect(await tokensOf(clientId)).toEqual(before);
    expect((await renew(pair.refresh_token)).status).toBe(200);
  });
});

describe("two exchanges at once", () => {
  it("of one code: one gets a pair", async () => {
    const { clientId, exchange } = await approved();
    const statuses = (await Promise.all([exchange(), exchange(), exchange()])).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 400, 400]);
    expect(await tokensOf(clientId)).toEqual({ access: 1, refresh: 1 });
  });

  it("of one refresh token: both get a pair that works", async () => {
    const { pair, renew } = await connected();
    const answers = await Promise.all([renew(pair.refresh_token), renew(pair.refresh_token)]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    for (const answer of answers) {
      const { access_token, refresh_token } = (await answer.json()) as Pair;
      expect(await works(access_token)).toBe(true);
      expect((await renew(refresh_token)).status).toBe(200);
    }
  });

  it("of a token whose app is disconnected meanwhile: it stays disconnected", async () => {
    const { clientId, pair, renew } = await connected();
    const org = await real
      .prepare("SELECT organization_id FROM oauth_refresh_tokens WHERE client_id = ?")
      .bind(clientId)
      .first<string>("organization_id");
    const disconnecting = around({
      before: async () => {
        await revokeOAuthConnection(real, org!, clientId);
      },
    });
    const res = await renew(pair.refresh_token, disconnecting);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    expect(await tokensOf(clientId)).toEqual({ access: 0, refresh: 1 });
    expect(await works(pair.access_token)).toBe(false);
  });
});

describe("how long a sign-in lasts (engram#399)", () => {
  it("is twelve hours, and the new pair belongs to the same account and scope", async () => {
    const { clientId, pair, renew } = await connected();
    expect(pair.expires_in).toBe(TWELVE_HOURS);
    const next = (await (await renew(pair.refresh_token)).json()) as Pair & { scope: string };
    expect(next.expires_in).toBe(TWELVE_HOURS);
    expect(next.scope).toBe("engram:read engram:write");

    const rows = await real
      .prepare(
        `SELECT DISTINCT organization_id, scope,
                ABS(unixepoch(expires_at) - unixepoch('now') - ?) < 60 AS twelve_hours
         FROM oauth_access_tokens WHERE client_id = ?`,
      )
      .bind(TWELVE_HOURS, clientId)
      .all<{ organization_id: string; scope: string; twelve_hours: number }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({ scope: "engram:read engram:write", twelve_hours: 1 });
  });

  it("ends at once when the person disconnects the app", async () => {
    const { clientId, pair } = await connected();
    expect(await works(pair.access_token)).toBe(true);
    const org = await real
      .prepare("SELECT organization_id FROM oauth_refresh_tokens WHERE client_id = ?")
      .bind(clientId)
      .first<string>("organization_id");
    await revokeOAuthConnection(real, org!, clientId);
    expect(await works(pair.access_token)).toBe(false);
  });
});
