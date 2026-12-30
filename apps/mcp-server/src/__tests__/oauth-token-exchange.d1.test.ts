import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { revokeOAuthConnection } from "@getengram/db";
import { hashApiKey } from "@getengram/shared";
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

interface Connection {
  clientId: string;
  email: string;
}

/**
 * A person about to finish connecting an app: everything up to the exchange.
 * Given a connection, the same person connects the same app once more.
 */
async function approved(before?: Connection) {
  const registered = await postJson("/oauth/register", { client_name: "App", redirect_uris: [REDIRECT] });
  const clientId = before?.clientId ?? ((await registered.json()) as { client_id: string }).client_id;
  const email = before?.email ?? `person${++people}@example.com`;
  const { verifier, challenge } = await pkcePair();
  const approve = await postJson("/oauth/authorize/approve", {
    supabase_token: await signSupabaseJwt(email),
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
  return { clientId, email, exchange };
}

async function connected(before?: Connection) {
  const { clientId, email, exchange } = await approved(before);
  const res = await exchange();
  expect(res.status).toBe(200);
  const pair = (await res.json()) as Pair;
  const renew = (token: string, db?: D1Database) =>
    post("/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: token }, db);
  return { clientId, email, pair, renew };
}

/** Whether a request with this token gets past sign-in. */
async function works(accessToken: string, db?: D1Database): Promise<boolean> {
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
    envOf(db),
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

const errorOf = async (res: Response) => {
  expect(res.status).toBe(400);
  const { error, error_description } = (await res.json()) as { error: string; error_description: string };
  expect(error).toBe("invalid_grant");
  return error_description;
};
const pairOf = async (res: Response) => {
  expect(res.status).toBe(200);
  return (await res.json()) as Pair;
};
const rowOf = async (refreshToken: string) =>
  (await real
    .prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?")
    .bind(await hashApiKey(refreshToken))
    .first<Record<string, string | number | null>>())!;
const orgOf = async (refreshToken: string) => (await rowOf(refreshToken)).organization_id as string;

/** As if every token of the app had been replaced this much earlier. */
const later = (clientId: string, modifier: string) =>
  real
    .prepare("UPDATE oauth_refresh_tokens SET revoked_at = datetime(revoked_at, ?) WHERE client_id = ? AND rotated_to IS NOT NULL")
    .bind(modifier, clientId)
    .run();

describe("a replaced refresh token that comes back (engram#871)", () => {
  it("still works when the new pair never arrived, however late and however often", async () => {
    const { clientId, pair, renew } = await connected();
    expect(await works(pair.access_token)).toBe(true);
    for (const wait of ["-2 minutes", "-20 hours", "-9 days"]) {
      await renew(pair.refresh_token); // the answer is lost
      await later(clientId, wait);
    }
    const arrived = await pairOf(await renew(pair.refresh_token));
    expect(await works(arrived.access_token)).toBe(true);
    await later(clientId, "-1 day");
    const next = await pairOf(await renew(arrived.refresh_token));
    expect(await works(next.access_token)).toBe(true);
  });

  it("ends the connection when somebody already uses what replaced it, and says so in the audit log", async () => {
    const { clientId, pair, renew } = await connected();
    const other = await pairOf(await renew(pair.refresh_token));
    expect(await works(other.access_token)).toBe(true);
    await later(clientId, "-2 minutes");

    expect(await errorOf(await renew(pair.refresh_token))).toMatch(/reuse/i);
    for (const { access_token } of [pair, other]) expect(await works(access_token)).toBe(false);
    for (const { refresh_token } of [pair, other]) expect(await errorOf(await renew(refresh_token))).toMatch(/revoked/i);
    const { results } = await real
      .prepare("SELECT action, resource_id, metadata FROM audit_log WHERE organization_id = ? AND action LIKE 'oauth.%'")
      .bind(await orgOf(pair.refresh_token))
      .all();
    expect(results).toEqual([
      { action: "oauth.connection.revoked", resource_id: clientId, metadata: '{"reason":"refresh_token_reused"}' },
    ]);
  });

  it("ends it as well when the new refresh token was used, and not its access token", async () => {
    const { clientId, pair, renew } = await connected();
    const second = await pairOf(await renew(pair.refresh_token));
    const third = await pairOf(await renew(second.refresh_token));
    await later(clientId, "-2 minutes");
    expect(await errorOf(await renew(pair.refresh_token))).toMatch(/reuse/i);
    expect(await errorOf(await renew(third.refresh_token))).toMatch(/revoked/i);
  });

  it("treats a pair that turns up after the app was given another as a copy", async () => {
    const { clientId, pair, renew } = await connected();
    const held = await pairOf(await renew(pair.refresh_token));
    await later(clientId, "-2 minutes");
    const given = await pairOf(await renew(pair.refresh_token));
    expect(await works(given.access_token)).toBe(true);
    await later(clientId, "-2 minutes");

    expect(await errorOf(await renew(held.refresh_token))).toMatch(/reuse/i);
    for (const { access_token } of [held, given]) expect(await works(access_token)).toBe(false);
  });

  it("gives every process of one client a pair when they renew at the same moment", async () => {
    const { clientId, pair, renew } = await connected();
    const pairs: Pair[] = [];
    for (let i = 0; i < 5; i++) {
      pairs.push(await pairOf(await renew(pair.refresh_token)));
      expect(await works(pairs[i].access_token)).toBe(true);
    }
    await later(clientId, "-1 hour");
    for (const each of pairs) {
      expect(await works(each.access_token)).toBe(true);
      await pairOf(await renew(each.refresh_token));
    }
  });

  it("does the same when they all missed an earlier answer", async () => {
    const { clientId, pair, renew } = await connected();
    await renew(pair.refresh_token); // lost
    await later(clientId, "-3 hours");
    for (let i = 0; i < 4; i++) {
      const each = await pairOf(await renew(pair.refresh_token));
      expect(await works(each.access_token)).toBe(true);
    }
  });

  it("forgives one more within the minute when the new pair is in use, and no third (#446)", async () => {
    const { clientId, pair, renew } = await connected();
    expect(await works((await pairOf(await renew(pair.refresh_token))).access_token)).toBe(true);
    await later(clientId, "-30 seconds");
    const second = await pairOf(await renew(pair.refresh_token));
    expect(await works(second.access_token)).toBe(true);
    expect(await errorOf(await renew(pair.refresh_token))).toMatch(/reuse/i);
    expect(await works(second.access_token)).toBe(false);
  });

  it("is refused once it has expired, even if nothing newer was ever used", async () => {
    const { clientId, pair, renew } = await connected();
    await renew(pair.refresh_token);
    await later(clientId, "-1 day");
    await real
      .prepare("UPDATE oauth_refresh_tokens SET expires_at = datetime('now', '-1 minute') WHERE token_hash = ?")
      .bind(await hashApiKey(pair.refresh_token))
      .run();
    expect(await errorOf(await renew(pair.refresh_token))).toMatch(/expired/i);
  });
});

describe("one connection ending leaves the others alone (engram#871)", () => {
  it("when the same person has connected the same app twice", async () => {
    const first = await connected();
    const second = await connected(first);
    expect(await orgOf(second.pair.refresh_token)).toBe(await orgOf(first.pair.refresh_token));
    const copy = await pairOf(await first.renew(first.pair.refresh_token));
    expect(await works(copy.access_token)).toBe(true);
    await later(first.clientId, "-1 hour");
    expect(await errorOf(await first.renew(first.pair.refresh_token))).toMatch(/reuse/i);

    expect(await works(copy.access_token)).toBe(false);
    expect(await works(second.pair.access_token)).toBe(true);
    await pairOf(await second.renew(second.pair.refresh_token));
  });

  it("when tokens left over from a connection that ended keep coming back", async () => {
    const old = await connected();
    const last = await pairOf(await old.renew(old.pair.refresh_token));
    expect(await works(last.access_token)).toBe(true);
    await revokeOAuthConnection(real, await orgOf(last.refresh_token), old.clientId);

    const now = await connected(old);
    for (const { refresh_token } of [old.pair, last, old.pair]) {
      expect(await errorOf(await old.renew(refresh_token))).toMatch(/revoked/i);
    }
    expect(await works(now.pair.access_token)).toBe(true);
    await pairOf(await now.renew(now.pair.refresh_token));
  });
});

describe("disconnecting an app", () => {
  it("holds when it renewed a moment ago and sends its old token again", async () => {
    const { clientId, pair, renew } = await connected();
    const next = await pairOf(await renew(pair.refresh_token));
    await revokeOAuthConnection(real, await orgOf(pair.refresh_token), clientId);
    for (const { refresh_token } of [pair, next]) expect(await errorOf(await renew(refresh_token))).toMatch(/revoked/i);
    for (const { access_token } of [pair, next]) expect(await works(access_token)).toBe(false);
  });

  it("holds when a code it was just given had not been exchanged", async () => {
    const before = await connected();
    const { exchange } = await approved(before);
    await revokeOAuthConnection(real, await orgOf(before.pair.refresh_token), before.clientId);
    expect((await exchange()).status).toBe(400);
  });
});

describe("tokens from before connections were recorded", () => {
  /** As the previous version left them: nothing in the new columns. */
  const forget = (clientId: string, where = "1 = 1") =>
    real.batch([
      real.prepare(`UPDATE oauth_refresh_tokens SET connection_id = NULL, used = NULL WHERE client_id = ? AND ${where}`).bind(clientId),
      real.prepare("UPDATE oauth_access_tokens SET refresh_hash = NULL WHERE client_id = ?").bind(clientId),
    ]);
  const issuedEarlier = async (token: string, modifier: string) =>
    real
      .prepare("UPDATE oauth_refresh_tokens SET created_at = datetime(created_at, ?) WHERE token_hash = ?")
      .bind(modifier, await hashApiKey(token))
      .run();

  it("still renew, and are recorded from then on", async () => {
    const { clientId, pair, renew } = await connected();
    await forget(clientId);
    const next = await pairOf(await renew(pair.refresh_token));
    const ids = [(await rowOf(pair.refresh_token)).connection_id, (await rowOf(next.refresh_token)).connection_id];
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
  });

  it("count as never used when the last one was not renewed and its access token has run out", async () => {
    const { clientId, pair, renew } = await connected();
    const lost = await pairOf(await renew(pair.refresh_token));
    await forget(clientId);
    await later(clientId, "-2 days");
    await issuedEarlier(lost.refresh_token, "-2 days");
    const next = await pairOf(await renew(pair.refresh_token));
    expect(await works(next.access_token)).toBe(true);
  });

  it("count as used before that, and only their own connection ends", async () => {
    const { clientId, email, pair, renew } = await connected();
    await renew(pair.refresh_token);
    await forget(clientId);
    const other = await connected({ clientId, email });
    await later(clientId, "-2 hours");
    expect(await errorOf(await renew(pair.refresh_token))).toMatch(/reuse/i);
    expect(await works(other.pair.access_token)).toBe(true);
  });

  it("are followed to the end: a copy of an early one ends what came of it since", async () => {
    const { clientId, pair, renew } = await connected();
    const second = await pairOf(await renew(pair.refresh_token));
    await forget(clientId);
    const third = await pairOf(await renew(second.refresh_token)); // recorded, unlike the first
    expect(await works(third.access_token)).toBe(true);
    await later(clientId, "-1 day");
    expect(await errorOf(await renew(pair.refresh_token))).toMatch(/reuse/i);
    expect(await works(third.access_token)).toBe(false);
    expect(await errorOf(await renew(third.refresh_token))).toMatch(/revoked/i);
  });

  it("stay dead when their connection had already been ended", async () => {
    const { clientId, email, pair, renew } = await connected();
    const last = await pairOf(await renew(pair.refresh_token));
    // How the previous version ended one: the links between tokens stayed.
    await real
      .prepare("UPDATE oauth_refresh_tokens SET revoked_at = datetime('now') WHERE client_id = ? AND revoked_at IS NULL")
      .bind(clientId)
      .run();
    await forget(clientId);
    await later(clientId, "-3 days");
    await issuedEarlier(last.refresh_token, "-3 days");
    const now = await connected({ clientId, email });
    for (const { refresh_token } of [pair, last, pair]) expect(await errorOf(await renew(refresh_token))).toMatch(/revoked/i);
    expect(await works(now.pair.access_token)).toBe(true);
    await pairOf(await now.renew(now.pair.refresh_token));
  });
});

describe("what the token endpoint costs", () => {
  it("notes a pair as used once, not on every request", async () => {
    const { pair } = await connected();
    let notes = 0;
    const counting = new Proxy(real, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/SET used = 1/.test(sql)) notes++;
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    for (let i = 0; i < 3; i++) expect(await works(pair.access_token, counting)).toBe(true);
    expect(notes).toBe(1);
  });

  it("reads only the person's own tokens, also when a token was replaced", async () => {
    const seen = new Set<string>();
    const watching = new Proxy(real, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/oauth_(refresh|access)_tokens/.test(sql)) seen.add(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { clientId, pair, renew } = await connected();
    await pairOf(await renew(pair.refresh_token, watching));
    await later(clientId, "-5 minutes");
    const next = await pairOf(await renew(pair.refresh_token, watching));
    await later(clientId, "-5 minutes");
    await real.prepare("UPDATE oauth_refresh_tokens SET connection_id = NULL WHERE client_id = ?").bind(clientId).run();
    expect(await works(next.access_token, watching)).toBe(true);
    await errorOf(await renew(pair.refresh_token, watching));
    await revokeOAuthConnection(watching, await orgOf(pair.refresh_token), clientId);

    expect(seen.size).toBeGreaterThan(10);
    for (const sql of seen) {
      const binds = Array(Math.max((sql.match(/\?(?!\d)/g) ?? []).length, /\?1/.test(sql) ? 1 : 0)).fill("x");
      const { results } = await real.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
      for (const { detail } of results) expect(detail, sql).not.toMatch(/^SCAN (?!line\b|\d+-ROW|CONSTANT)/);
    }
  });
});
