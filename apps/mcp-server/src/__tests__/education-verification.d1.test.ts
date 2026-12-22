import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import app from "../index.js";
import { VERIFY_SEND_TIMEOUT_MS } from "../routes/student.js";
import { REVERIFY_SEND_TIMEOUT_MS, sendStudentReverifyReminders } from "../cron/student-reverify.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv, noAnswer, shortLimits } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * University-address verification for education pricing, against real
 * SQLite with the real migrations, driven through the whole app with
 * engram-web stubbed.
 *
 * - /verify takes exactly one plain address (plainAddress, the website's
 *   grammar) and refuses anything else before a row is written or the
 *   website is asked. "<eve@example.com>ada@university.example.edu" used to
 *   pass as a university address and was mailed whole, so the link went to
 *   eve@example.com.
 * - The address is stored and mailed in canonical form.
 * - Only an email engram-web accepted is reported as sent.
 *   - When the website answers that it sent nothing, the row is deleted and
 *     the answer is 503 send_failed, so a failure uses none of the day's five
 *     attempts. Only a website 400 naming the recipient
 *     ({error: "invalid_to"}) blames the address: 400 invalid_email.
 *   - With no answer (the time limit, a failed connection, a platform 502 or
 *     504) the email may still arrive. The row stays, so its link works and
 *     the attempt counts: 503 send_unconfirmed.
 * - The daily cap is checked in the statement that writes the row, so
 *   requests sent together cannot pass it.
 * - /confirm checks the stored address again, so a crafted row written
 *   before this change never becomes the org's university address.
 * - The reminder cron mails only a plain address, with a time limit.
 */

const WORKER = "https://mcp.example.test";
const APP_URL = "https://app.example.test";
const BEARER = "internal-education-test";
const OWNER_KEY = `engram_sk_live_${"e".repeat(32)}`;
const UNI = "university.example.edu";

const INVALID_EMAIL = {
  error: "invalid_email",
  message: "Enter one university email address, like name@university.edu.",
};
const SEND_FAILED = {
  error: "send_failed",
  message:
    "We couldn't send the email to that address. Check it and try again in a few minutes, " +
    "or write to hello@getengram.app.",
};
const SEND_UNCONFIRMED = {
  error: "send_unconfirmed",
  message:
    "We couldn't confirm the email was sent, and it may still arrive. Check your inbox and spam " +
    "folder for a few minutes before trying again.",
};
const EMAIL_UNAVAILABLE = {
  error: "email_unavailable",
  message: "Verification emails can't be sent right now. Try again later, or write to hello@getengram.app.",
};
const INVALID_TOKEN = {
  error: "invalid_token",
  message: "That verification link is invalid or has expired. Request a new one.",
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** One request the worker made to engram-web. */
interface WebCall {
  route: string;
  auth: string | null;
  body: Record<string, unknown>;
  signal: AbortSignal | null;
}

/** Planner statistics written into sqlite_stat1, the way ANALYZE would. Illustrative, not measured. */
const BUSY_STATS: Array<[table: string, index: string | null, stat: string]> = [
  ["organizations", null, "100000"],
  ["organizations", "sqlite_autoindex_organizations_1", "100000 1"],
  ["organizations", "idx_organizations_student_expires", "2000 2"],
  ["student_verifications", null, "500000"],
  ["student_verifications", "sqlite_autoindex_student_verifications_1", "500000 1"],
  ["student_verifications", "idx_student_verifications_token", "500000 1"],
  ["student_verifications", "idx_student_verifications_org", "500000 50 2"],
];

async function withStats(db: D1Database): Promise<void> {
  await db.prepare("ANALYZE").run(); // creates sqlite_stat1
  await db.batch([
    db.prepare("DELETE FROM sqlite_stat1"),
    ...BUSY_STATS.map(([table, index, stat]) =>
      db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)").bind(table, index, stat),
    ),
  ]);
  await db.prepare("ANALYZE sqlite_schema").run(); // the planner reloads them
}

/** One line per plan step, as EXPLAIN QUERY PLAN prints them. */
async function planOf(db: D1Database, sql: string): Promise<string[]> {
  const params = (sql.match(/\?/g) ?? []).map(() => "x");
  const { results } = await db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail);
}

/** `db`, recording the SQL of every statement prepared on it. */
function recording(db: D1Database): { db: D1Database; sql: string[] } {
  const sql: string[] = [];
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          sql.push(query);
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped, sql };
}

describe("university-address verification, against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;
  let busy: D1Database;
  /** A fresh org per test: the per-org request limit lives for the whole file. */
  let org: string;
  let seq = 0;
  /** Every request the worker made to engram-web. */
  let web: WebCall[];
  /** What engram-web answers. */
  let answer: (call: WebCall) => Response | Promise<Response>;
  /** Every console line, for checking what the logs carry. */
  let logged: string[];
  const pending: Array<Promise<unknown>> = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "education-verification", BUSY: "education-verification-busy" },
    });
    db = await mf.getD1Database("DB");
    busy = await mf.getD1Database("BUSY");
    await applyAllMigrations(db);
    await applyAllMigrations(busy);
    await withStats(busy);
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    await db.batch(
      ["audit_log", "student_verifications", "api_keys", "organizations"].map((t) => db.prepare(`DELETE FROM ${t}`)),
    );
    org = `org_edu_${++seq}`;
    await db
      .prepare("INSERT INTO organizations (id, name, email, tier) VALUES (?, 'Edu', 'owner@example.com', 'free')")
      .bind(org)
      .run();
    await db
      .prepare(
        "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes) VALUES ('key_owner', ?, ?, ?, 'Default', 'read,write,search,delete')",
      )
      .bind(org, await hashApiKey(OWNER_KEY), OWNER_KEY.slice(0, 20))
      .run();

    web = [];
    answer = () => json({ sent: true }, 200);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.origin !== APP_URL || !url.pathname.startsWith("/api/email/")) {
          throw new Error(`unexpected request to ${url}`);
        }
        const call: WebCall = {
          route: url.pathname,
          auth: new Headers(init?.headers).get("authorization"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          signal: init?.signal ?? null,
        };
        web.push(call);
        return answer(call);
      }),
    );
    logged = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    }
  });

  afterEach(async () => {
    await Promise.allSettled(pending.splice(0));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function env(overrides: Record<string, unknown> = {}, database: D1Database = db): Env {
    return { ...createMockEnv(database), APP_URL, INTERNAL_CRON_SECRET: BEARER, ...overrides } as unknown as Env;
  }

  async function call(path: string, body: unknown, opts: { key?: string | null; env?: Env } = {}) {
    const key = opts.key === undefined ? OWNER_KEY : opts.key;
    const res = await app.fetch(
      new Request(`${WORKER}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      opts.env ?? env(),
      ctx,
    );
    const out = { status: res.status, body: (await res.json()) as Record<string, unknown> };
    await Promise.allSettled(pending.splice(0));
    return out;
  }
  const verify = (email: unknown, e?: Env) => call("/api/student/verify", { email }, { env: e });
  const confirm = (token: unknown) => call("/api/student/confirm", { token }, { key: null });

  const rows = async () =>
    (
      await db
        .prepare("SELECT email, consumed_at FROM student_verifications WHERE organization_id = ? ORDER BY rowid")
        .bind(org)
        .all<{ email: string; consumed_at: string | null }>()
    ).results;
  /** The org's audit rows, each as its action beside its metadata. */
  const audits = async (): Promise<Array<Record<string, unknown>>> =>
    (
      await db
        .prepare("SELECT action, metadata FROM audit_log WHERE organization_id = ? ORDER BY rowid")
        .bind(org)
        .all<{ action: string; metadata: string }>()
    ).results.map((r) => ({ action: r.action, ...(JSON.parse(r.metadata) as Record<string, unknown>) }));
  const verification = async () =>
    db
      .prepare("SELECT student_email, student_verified_at, student_expires_at FROM organizations WHERE id = ?")
      .bind(org)
      .first<{ student_email: string | null; student_verified_at: string | null; student_expires_at: string | null }>();
  /** A pending verification written straight into the table, as rows from before this change were. */
  async function pendingRow(email: string, token: string): Promise<void> {
    await db
      .prepare("INSERT INTO student_verifications (id, organization_id, email, token_hash) VALUES (?, ?, ?, ?)")
      .bind(`stv_${token}`, org, email, await hashApiKey(token))
      .run();
  }
  const tokenOf = (verifyUrl: unknown) => new URL(String(verifyUrl)).searchParams.get("token");

  describe("POST /api/student/verify", () => {
    it("refuses anything but one plain address, before writing a row or asking the website", async () => {
      const notPlain: unknown[] = [
        `<eve@example.com>ada@${UNI}`,
        `Ada <ada@${UNI}>`,
        `eve@example.com,ada@${UNI}`,
        `eve@example.com;ada@${UNI}`,
        `"eve@example.com"@${UNI}`,
        `ada(eve@example.com)@${UNI}`,
        `weird@name@${UNI}`,
        `ada@${UNI}.`,
        "ada@[192.0.2.1]",
        `adä@${UNI}`,
        `${"a".repeat(232)}@${UNI}`,
        "",
        undefined,
        null,
        42,
        [`ada@${UNI}`],
        { address: `ada@${UNI}` },
      ];
      for (const email of notPlain) {
        expect(await verify(email), JSON.stringify(email)).toEqual({ status: 400, body: INVALID_EMAIL });
      }
      // Bodies that are not an object with an address.
      for (const body of ["null", "not json", `"ada@${UNI}"`, `["ada@${UNI}"]`]) {
        expect(await call("/api/student/verify", body), body).toEqual({ status: 400, body: INVALID_EMAIL });
      }
      expect(web).toEqual([]);
      expect(await rows()).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it("refuses a plain address that is not a university's, before asking the website", async () => {
      expect(await verify("Ada@Example.com")).toMatchObject({
        status: 422,
        body: { error: "not_academic", domain: "example.com" },
      });
      expect(web).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it("mails and stores exactly the canonical address, which /confirm then records", async () => {
      const canonical = `ada@${UNI}`;
      expect(await verify("  Ada@University.Example.EDU ")).toEqual({
        status: 200,
        body: { sent: true, email: canonical, expires_minutes: 60 },
      });
      expect(web).toHaveLength(1);
      expect(web[0]).toMatchObject({
        route: "/api/email/student-verify",
        auth: `Bearer ${BEARER}`,
        body: { to: canonical, expires_minutes: 60 },
      });
      expect(String(web[0].body.verify_url)).toMatch(`${APP_URL}/student/confirm?token=`);
      expect(await rows()).toEqual([{ email: canonical, consumed_at: null }]);
      expect(await audits()).toEqual([{ action: "student.verify_sent", domain: UNI, delivered: true }]);

      expect(await confirm(tokenOf(web[0].body.verify_url))).toEqual({
        status: 200,
        body: { verified: true, email: canonical, expires_in_months: 12 },
      });
      expect(await verification()).toMatchObject({ student_email: canonical });
      expect((await verification())?.student_verified_at).not.toBeNull();
      expect((await audits()).map((a) => a.action)).toEqual(["student.verify_sent", "student.verified"]);
    });

    it("answers 503 when the website fails and keeps no row, so six failures leave the seventh attempt free", async () => {
      answer = () => json({ error: "internal" }, 500);
      for (let i = 1; i <= 6; i++) {
        expect(await verify(`ada@${UNI}`), `attempt ${i}`).toEqual({ status: 503, body: SEND_FAILED });
        expect(await rows(), `attempt ${i}`).toEqual([]);
      }
      answer = () => json({ sent: true }, 200);
      expect(await verify(`ada@${UNI}`)).toMatchObject({ status: 200, body: { sent: true } });
      expect(await rows()).toHaveLength(1);
      expect(web).toHaveLength(7);
      const delivered = (await audits()).map((a) => a.delivered);
      expect(delivered).toEqual([false, false, false, false, false, false, true]);
    });

    it("still allows five sent emails a day", async () => {
      for (let i = 1; i <= 5; i++) expect((await verify(`ada@${UNI}`)).status, `send ${i}`).toBe(200);
      expect(await verify(`ada@${UNI}`)).toMatchObject({ status: 429, body: { error: "rate_limited" } });
      expect(web).toHaveLength(5);
    });

    it("never passes the daily cap, even for requests sent together", async () => {
      const answers = await Promise.all(Array.from({ length: 12 }, () => verify(`ada@${UNI}`)));
      expect(answers.map((a) => a.status).sort()).toEqual([...Array(5).fill(200), ...Array(7).fill(429)]);
      expect(await rows()).toHaveLength(5);
      expect(web).toHaveLength(5);
    });

    it("a failed attempt removes only its own row: the links already sent still work and still count", async () => {
      for (let i = 1; i <= 4; i++) expect((await verify(`ada@${UNI}`)).status, `send ${i}`).toBe(200);
      const firstToken = tokenOf(web[0].body.verify_url);
      answer = () => json({ error: "internal" }, 500);
      expect(await verify(`ada@${UNI}`)).toEqual({ status: 503, body: SEND_FAILED });
      expect(await rows()).toHaveLength(4);
      answer = () => json({ sent: true }, 200);
      expect((await verify(`ada@${UNI}`)).status).toBe(200);
      expect(await verify(`ada@${UNI}`)).toMatchObject({ status: 429, body: { error: "rate_limited" } });
      expect(await confirm(firstToken)).toMatchObject({ status: 200, body: { verified: true } });
    });

    it("counts an attempt the website never answered, and its link works if the email arrives late", async () => {
      shortLimits();
      const unanswered: Array<(c: WebCall) => Response | Promise<Response>> = [
        (c) => noAnswer(c.signal),
        () => {
          throw new TypeError("fetch failed");
        },
        () => new Response("Bad Gateway", { status: 502 }),
        () => new Response("An error occurred with your deployment", { status: 504 }),
        (c) => noAnswer(c.signal),
      ];
      for (const [i, reply] of unanswered.entries()) {
        answer = reply;
        expect(await verify(`ada@${UNI}`), `attempt ${i + 1}`).toEqual({ status: 503, body: SEND_UNCONFIRMED });
      }
      expect(await rows()).toHaveLength(5);
      expect((await audits()).map((a) => a.delivered)).toEqual([null, null, null, null, null]);

      // The five count: a sixth is refused before the website is asked.
      answer = () => json({ sent: true }, 200);
      expect(await verify(`ada@${UNI}`)).toMatchObject({ status: 429, body: { error: "rate_limited" } });
      expect(web).toHaveLength(5);

      // The first email arrives after all, and its link works.
      expect(await confirm(tokenOf(web[0].body.verify_url))).toEqual({
        status: 200,
        body: { verified: true, email: `ada@${UNI}`, expires_in_months: 12 },
      });
    });

    it("blames the address only for a website 400 that names the recipient", async () => {
      answer = () => json({ error: "invalid_to" }, 400);
      expect(await verify(`ada@${UNI}`)).toEqual({ status: 400, body: INVALID_EMAIL });

      // The website also answers 400 for its own faults, such as a verify_url
      // that is not its confirm page (an APP_URL mismatch). Not the user's.
      const notTheAddress: Array<() => Response> = [
        () => json({ error: "verify_url must be a getengram.app/student/confirm link" }, 400),
        () => json({ error: "missing to or verify_url" }, 400),
        () => new Response("Bad Request", { status: 400 }),
        () => json({ error: "invalid_to" }, 422),
        () => json({ error: "unauthorized" }, 401),
      ];
      for (const reply of notTheAddress) {
        answer = reply;
        expect(await verify(`ada@${UNI}`)).toEqual({ status: 503, body: SEND_FAILED });
      }
      expect(web).toHaveLength(6);
      expect(await rows()).toEqual([]);
      expect((await audits()).every((a) => a.delivered === false)).toBe(true);
    });

    it("stops waiting for a website that never answers after VERIFY_SEND_TIMEOUT_MS, and keeps the row", async () => {
      shortLimits();
      answer = (c) => noAnswer(c.signal);
      expect(await verify(`ada@${UNI}`)).toEqual({ status: 503, body: SEND_UNCONFIRMED });
      expect(VERIFY_SEND_TIMEOUT_MS).toBe(15_000);
      expect(AbortSignal.timeout).toHaveBeenCalledWith(VERIFY_SEND_TIMEOUT_MS);
      expect(web[0].signal?.aborted).toBe(true);
      expect(await rows()).toEqual([{ email: `ada@${UNI}`, consumed_at: null }]);
      expect(await audits()).toEqual([{ action: "student.verify_sent", domain: UNI, delivered: null }]);
    });

    it("says email is unavailable, before writing anything, when the website or its bearer is missing", async () => {
      expect(await verify(`ada@${UNI}`, env({ INTERNAL_CRON_SECRET: undefined }))).toEqual({
        status: 503,
        body: EMAIL_UNAVAILABLE,
      });
      expect(await verify(`ada@${UNI}`, env({ APP_URL: "" }))).toEqual({ status: 503, body: EMAIL_UNAVAILABLE });
      expect(web).toEqual([]);
      expect(await rows()).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it("logs the org, never the address, on every path that logs", async () => {
      shortLimits();
      const replies: Array<(c: WebCall) => Response | Promise<Response>> = [
        () => json({ error: "internal" }, 500),
        () => json({ error: "invalid_to" }, 400),
        (c) => noAnswer(c.signal),
        () => {
          throw new TypeError("fetch failed");
        },
        () => new Response("Bad Gateway", { status: 502 }),
      ];
      for (const reply of replies) {
        answer = reply;
        expect((await verify(`ada@${UNI}`)).status).not.toBe(200);
      }
      await verify(`ada@${UNI}`, env({ INTERNAL_CRON_SECRET: undefined }));
      expect(logged.length).toBeGreaterThanOrEqual(replies.length + 1);
      for (const line of logged) {
        expect(line).toContain(org);
        expect(line).not.toContain("@");
      }
    });
  });

  describe("POST /api/student/confirm", () => {
    it("refuses a pending link whose stored address is not one plain address, and leaves the org unverified", async () => {
      const crafted = [
        `<eve@example.test>ada@${UNI}`,
        `eve@example.test,ada@${UNI}`,
        `"eve@example.test"@${UNI}`,
        `weird@name@${UNI}`,
      ];
      for (const [i, email] of crafted.entries()) {
        await pendingRow(email, `crafted-${i}`);
        expect(await confirm(`crafted-${i}`), email).toEqual({ status: 400, body: INVALID_TOKEN });
      }
      expect(await verification()).toEqual({ student_email: null, student_verified_at: null, student_expires_at: null });
      expect((await rows()).every((r) => r.consumed_at === null)).toBe(true);
      expect(await audits()).toEqual([]);
    });

    it("records the canonical form of a pending address", async () => {
      await pendingRow("  Ada@University.Example.EDU ", "legacy");
      expect(await confirm("legacy")).toEqual({
        status: 200,
        body: { verified: true, email: `ada@${UNI}`, expires_in_months: 12 },
      });
      expect(await verification()).toMatchObject({ student_email: `ada@${UNI}` });
      expect(await audits()).toEqual([{ action: "student.verified", domain: UNI }]);
    });

    it("does not verify a deleted organization", async () => {
      await db.prepare("UPDATE organizations SET deleted_at = datetime('now') WHERE id = ?").bind(org).run();
      await pendingRow(`ada@${UNI}`, "deleted");
      expect(await confirm("deleted")).toEqual({ status: 400, body: INVALID_TOKEN });
      expect(await verification()).toEqual({ student_email: null, student_verified_at: null, student_expires_at: null });
      expect(await audits()).toEqual([]);
      // The link is spent all the same.
      expect((await rows())[0].consumed_at).not.toBeNull();
    });

    it("answers 400, not 500, for a token that is not a string", async () => {
      const refused = { status: 400, body: { error: "invalid_request", message: "token is required" } };
      expect(await confirm(42)).toEqual(refused);
      expect(await confirm(["legacy"])).toEqual(refused);
      expect(await call("/api/student/confirm", "null", { key: null })).toEqual(refused);
    });
  });

  describe("the re-verify reminder", () => {
    /** A Student whose verification runs out in 13.5 days: inside the reminder's one-day window. */
    async function dueStudent(id: string, email: string | null, studentEmail: string | null): Promise<void> {
      await db
        .prepare(
          `INSERT INTO organizations (id, name, email, tier, student_email, student_verified_at, student_expires_at)
           VALUES (?, 'Due', ?, 'student', ?, datetime('now', '-351 days'), datetime('now', '+13 days', '+12 hours'))`,
        )
        .bind(id, email, studentEmail)
        .run();
    }

    it("mails the university address, or the account email when that is not plain, and skips an org with neither", async () => {
      await dueStudent("org_due_uni", "not an address", ` Ada@${UNI} `);
      await dueStudent("org_due_crafted", " Owner@Example.com ", `<eve@example.com>ada@${UNI}`);
      await dueStudent("org_due_neither", "<owner@example.com>", `eve@example.com,ada@${UNI}`);
      await dueStudent("org_due_none", null, null);

      expect(await sendStudentReverifyReminders(env())).toBe(2);
      expect(web.map((c) => [c.route, c.body.to]).sort()).toEqual([
        ["/api/email/student-reverify", `ada@${UNI}`],
        ["/api/email/student-reverify", "owner@example.com"],
      ]);
      expect(web.every((c) => c.auth === `Bearer ${BEARER}` && typeof c.body.expires_at === "string")).toBe(true);
      // The skipped orgs are named by id, and no address reaches the log.
      expect(logged.filter((l) => l.includes("org_due_neither"))).toHaveLength(1);
      expect(logged.filter((l) => l.includes("org_due_none"))).toHaveLength(1);
      for (const line of logged) expect(line).not.toContain("@");
    });

    it("gives up on a reminder the website never answers, and goes on to the next", async () => {
      shortLimits();
      await dueStudent("org_due_a", "owner-a@example.com", `ada@${UNI}`);
      await dueStudent("org_due_b", "owner-b@example.com", "bea@university.example.edu");
      answer = (c) => (c.body.to === `ada@${UNI}` ? noAnswer(c.signal) : json({ sent: true }, 200));

      expect(await sendStudentReverifyReminders(env())).toBe(1);
      expect(web).toHaveLength(2);
      expect(REVERIFY_SEND_TIMEOUT_MS).toBe(15_000);
      expect(AbortSignal.timeout).toHaveBeenCalledWith(REVERIFY_SEND_TIMEOUT_MS);
      expect(logged.some((l) => l.includes("org_due_a"))).toBe(true);
    });

    it("names only the org when a reminder fails, whichever way it fails", async () => {
      shortLimits();
      await dueStudent("org_due_x", "owner-x@example.com", `ada@${UNI}`);
      await dueStudent("org_due_y", "owner-y@example.com", `bea@${UNI}`);
      await dueStudent("org_due_z", "owner-z@example.com", `cy@${UNI}`);
      answer = (c) => {
        if (c.body.to === `ada@${UNI}`) return noAnswer(c.signal);
        if (c.body.to === `bea@${UNI}`) return json({ error: "internal" }, 500);
        throw new TypeError("fetch failed");
      };

      expect(await sendStudentReverifyReminders(env())).toBe(0);
      expect(web).toHaveLength(3);
      for (const id of ["org_due_x", "org_due_y", "org_due_z"]) {
        expect(logged.filter((l) => l.includes(id)), id).toHaveLength(1);
      }
      for (const line of logged) expect(line).not.toContain("@");
    });
  });

  it("every statement these paths issue seeks an index, with and without planner statistics", async () => {
    const rec = recording(db);
    const e = env({}, rec.db);
    answer = () => json({ error: "internal" }, 500);
    expect((await verify(`ada@${UNI}`, e)).status).toBe(503); // the DELETE of a row nothing was sent for
    answer = () => json({ sent: true }, 200);
    expect((await verify(`ada@${UNI}`, e)).status).toBe(200);
    expect((await call("/api/student/confirm", { token: tokenOf(web[1].body.verify_url) }, { key: null, env: e })).status).toBe(200);
    await sendStudentReverifyReminders(e);

    const statements = [...new Set(rec.sql)].filter((q) => /student_verifications|student_email|student_expires_at/.test(q));
    expect(statements.some((q) => /^\s*DELETE FROM student_verifications/.test(q))).toBe(true);
    expect(statements.some((q) => /AND deleted_at IS NULL/.test(q) && /UPDATE organizations/.test(q))).toBe(true);
    // The cap and the row are one statement, and it counts through the org index.
    expect(statements.some((q) => /INSERT INTO student_verifications[\s\S]*SELECT COUNT\(\*\)/.test(q))).toBe(true);
    expect(statements.some((q) => /^\s*SELECT COUNT\(\*\)/.test(q))).toBe(false);
    for (const [name, planner] of [
      ["without statistics", db],
      ["with statistics", busy],
    ] as const) {
      for (const sql of statements) {
        const plan = await planOf(planner, sql);
        const label = `${name}: ${sql.replace(/\s+/g, " ").trim()}\n${plan.join("\n")}`;
        expect(plan.filter((line) => /^SCAN (organizations|student_verifications)\b/.test(line)), label).toEqual([]);
        // Only an INSERT … VALUES reads nothing.
        if (!/^\s*INSERT\b[\s\S]*\bVALUES\b/i.test(sql)) {
          expect(plan.some((line) => /^SEARCH (organizations|student_verifications) USING /.test(line)), label).toBe(true);
        }
        if (/^\s*INSERT INTO student_verifications/.test(sql)) {
          expect(plan, label).toContainEqual(expect.stringMatching(/USING (COVERING )?INDEX idx_student_verifications_org \(organization_id=\? AND created_at>\?\)/));
        }
      }
    }
  });
});
