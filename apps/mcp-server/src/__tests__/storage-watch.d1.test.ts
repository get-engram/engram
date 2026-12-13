import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Miniflare } from "miniflare";
import app from "../index.js";
import type { NightlyClear } from "../services/chunk-mover-do.js";
import { buildDailyReport } from "../services/daily-report.js";
import {
  D1_MAX_BYTES,
  readDatabaseSizes,
  storageReport,
  watchDatabaseSizes,
} from "../services/storage-watch.js";
import { noAnswer, shortLimits } from "./helpers.js";
import { applyAllMigrations, applyShardMigrations } from "./miniflare.js";
import type { Env } from "../types.js";

/**
 * How full each D1 database is (engram#862), against two real SQLite
 * databases with the real migrations: the hourly readings, the changes
 * measured from them, and the one email per level. Only the size D1 gives
 * with a query is made up, since a test database cannot hold 9 GB.
 */

const APP_URL = "https://app.example.test";
const SECRET = "internal-storage-watch-test";
const ADMIN = "admin-storage-watch-test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 20 s into an hour, when the first tick of that hour runs. */
const NOW = Date.parse("2026-03-10T14:00:20.000Z");
const GB = 1_000_000_000;

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

describe("storage watch (engram#862), against real SQLite", () => {
  let mf: Miniflare;
  let main: D1Database;
  let shard: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "storage-watch-main", SHARD_A: "storage-watch-shard" },
    });
    main = await mf.getD1Database("DB");
    shard = await mf.getD1Database("SHARD_A");
    await applyAllMigrations(main);
    await applyShardMigrations(shard);
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  /** The size D1 gives for each database; an Error fails the query instead. */
  let sizes: Record<"DB" | "SHARD_A", number | Error>;
  /** How many of the next size queries D1 turns away, its queue being full. */
  let turnedAway: number;
  /** Statements that fail in the main database. */
  let refused: RegExp | null;
  /** Runs around the statement that claims an alert. */
  let aroundClaim: ((claim: () => Promise<D1Result>) => Promise<D1Result>) | null;
  /** What each walker says of its last nightly clear; an Error is no answer. */
  let nightly: Record<string, Partial<NightlyClear> | null | Error>;

  /** The real database, with its size and its refusals as set above. */
  function standIn(name: "DB" | "SHARD_A", db: D1Database): D1Database {
    return new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql === "SELECT 1") {
              return {
                all: async () => {
                  if (turnedAway-- > 0) throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
                  const size = sizes[name];
                  if (size instanceof Error) throw size;
                  return { success: true, results: [{ 1: 1 }], meta: { size_after: size, rows_read: 0 } };
                },
              };
            }
            if (name === "DB" && refused?.test(sql)) {
              const fail = async () => {
                throw new Error("D1_ERROR: refused (test)");
              };
              const failing = { bind: () => failing, run: fail, first: fail, all: fail };
              return failing;
            }
            const stmt = target.prepare(sql);
            const around = aroundClaim;
            if (!around || !/INTO database_size_alerts/.test(sql)) return stmt;
            return { bind: (...args: unknown[]) => ({ run: () => around(() => stmt.bind(...args).run()) }) };
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  function env(extra: Record<string, unknown> = {}): Env {
    return {
      DB: standIn("DB", main),
      SHARD_A: standIn("SHARD_A", shard),
      CHUNK_MOVER: {
        idFromName: (name: string) => name,
        get: (name: string) => ({
          fetch: async () => {
            const said = nightly[name];
            if (said instanceof Error) throw said;
            return Response.json({ active: false, nightly: said });
          },
        }),
      },
      APP_URL,
      INTERNAL_CRON_SECRET: SECRET,
      ADMIN_SECRET: ADMIN,
      ...extra,
    } as unknown as Env;
  }

  interface Alert {
    database: string;
    size_bytes: number;
    max_bytes: number;
    percent: number;
    day_change_bytes: number | null;
  }
  interface Post {
    url: string;
    auth: string | null;
    body: { generated_at: string; storage_alert: Alert };
  }
  /** What the website was sent, refused or not. */
  let posts: Post[];
  /** The website's answer; "throw" never connects. */
  let answer: (alert: Alert, signal?: AbortSignal | null) => number | "throw" | Promise<number>;
  /** "DB 90", "SHARD_A 95" and so on, in the order sent. */
  const sent = () => posts.map((p) => `${p.body.storage_alert.database} ${p.body.storage_alert.percent}`);

  let errors: string[];

  beforeEach(async () => {
    await main.batch([main.prepare("DELETE FROM database_sizes"), main.prepare("DELETE FROM database_size_alerts")]);
    sizes = { DB: 5 * GB, SHARD_A: 1 * GB };
    turnedAway = 0;
    refused = null;
    aroundClaim = null;
    nightly = { "chunk-mover": null, "chunk-mover:SHARD_A": null };
    posts = [];
    answer = () => 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Post["body"];
        posts.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body });
        const status = await answer(body.storage_alert, init?.signal);
        if (status === "throw") throw new Error("connect timeout");
        return new Response(status === 200 ? '{"sent":true}' : "refused", { status });
      }),
    );
    errors = [];
    vi.spyOn(console, "error").mockImplementation((m: string) => void errors.push(String(m)));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const readings = async () =>
    (
      await main
        .prepare("SELECT binding, hour, size_bytes FROM database_sizes ORDER BY binding, hour")
        .all<{ binding: string; hour: string; size_bytes: number }>()
    ).results.map((r) => [r.binding, r.hour, r.size_bytes]);

  const alerts = async () =>
    (
      await main
        .prepare("SELECT binding, percent, sent_at FROM database_size_alerts ORDER BY binding")
        .all<{ binding: string; percent: number; sent_at: string | null }>()
    ).results;

  /** A stored reading from `ago` ms before NOW. */
  const stored = (ago: number, size: number, binding = "DB") =>
    main
      .prepare("INSERT INTO database_sizes (binding, hour, size_bytes) VALUES (?, ?, ?)")
      .bind(binding, new Date(NOW - ago).toISOString().slice(0, 19).replace("T", " "), size)
      .run();

  describe("the sizes", () => {
    it("are D1's own, the main database first", async () => {
      const real = { DB: main, SHARD_A: shard } as unknown as Env;
      const [db, a, ...more] = await readDatabaseSizes(real);
      expect(more).toEqual([]);
      expect(db).toEqual({ database: "DB", size_bytes: (await main.prepare("SELECT 2").all()).meta.size_after });
      expect(a).toEqual({ database: "SHARD_A", size_bytes: (await shard.prepare("SELECT 2").all()).meta.size_after });
      expect(a.size_bytes).toBeGreaterThan(0);
      expect(db.size_bytes).toBeGreaterThan(a.size_bytes);
    });

    it("leave out a database that cannot be read, and only that one", async () => {
      sizes.DB = new Error("D1_ERROR: overloaded (test)");
      expect(await readDatabaseSizes(env())).toEqual([{ database: "SHARD_A", size_bytes: 1 * GB }]);
      expect(errors).toEqual(["[storage] could not read the size of DB: D1_ERROR: overloaded (test)"]);
    });

    it("leave out an answer without a size, rather than call it empty", async () => {
      sizes.SHARD_A = undefined as unknown as number;
      expect((await readDatabaseSizes(env())).map((s) => s.database)).toEqual(["DB"]);
    });
  });

  describe("the readings", () => {
    it("are the first of each UTC hour, for every database", async () => {
      await watchDatabaseSizes(env(), NOW);
      sizes = { DB: 6 * GB, SHARD_A: 2 * GB };
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      await watchDatabaseSizes(env(), NOW + 59 * 60_000);
      expect(await readings()).toEqual([
        ["DB", "2026-03-10 14:00:00", 5 * GB],
        ["SHARD_A", "2026-03-10 14:00:00", 1 * GB],
      ]);

      // The job missed the start of this one.
      await watchDatabaseSizes(env(), NOW + HOUR + 25 * 60_000);
      expect(await readings()).toEqual([
        ["DB", "2026-03-10 14:00:00", 5 * GB],
        ["DB", "2026-03-10 15:00:00", 6 * GB],
        ["SHARD_A", "2026-03-10 14:00:00", 1 * GB],
        ["SHARD_A", "2026-03-10 15:00:00", 2 * GB],
      ]);
    });

    it("go on for one database while another cannot be read", async () => {
      sizes.DB = new Error("D1_ERROR: overloaded (test)");
      await watchDatabaseSizes(env(), NOW);
      expect(await readings()).toEqual([["SHARD_A", "2026-03-10 14:00:00", 1 * GB]]);
    });

    it("are kept for 60 days, also those of a database no longer bound", async () => {
      await stored(60 * DAY + HOUR, 1);
      await stored(60 * DAY + HOUR, 2, "SHARD_OLD");
      await stored(60 * DAY - HOUR, 3);
      await watchDatabaseSizes(env({ SHARD_A: undefined }), NOW);
      expect(await readings()).toEqual([
        ["DB", "2026-01-09 15:00:20", 3],
        ["DB", "2026-03-10 14:00:00", 5 * GB],
      ]);
    });

    it("are pruned only by a run that stored one", async () => {
      await watchDatabaseSizes(env(), NOW);
      await stored(61 * DAY, 1);
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(await readings()).toHaveLength(3);
      await watchDatabaseSizes(env(), NOW + HOUR);
      expect((await readings()).map(([, , size]) => size)).not.toContain(1);
    });
  });

  describe("the changes", () => {
    const changes = async () => {
      const [db] = await storageReport(env(), NOW);
      return [db.day_change_bytes, db.week_change_bytes];
    };

    it("are null without a reading near enough", async () => {
      expect(await changes()).toEqual([null, null]);
      await stored(22 * HOUR - 60_000, 1 * GB);
      await stored(28 * HOUR + 60_000, 1 * GB);
      await stored(7 * DAY - 12 * HOUR - 60_000, 1 * GB);
      await stored(7 * DAY + 12 * HOUR + 60_000, 1 * GB);
      expect(await changes()).toEqual([null, null]);
    });

    it("over a day: from the reading nearest to 24 hours ago, 22 to 28 hours ago", async () => {
      await stored(28 * HOUR, 1 * GB);
      expect(await changes()).toEqual([4 * GB, null]);
      await stored(22 * HOUR, 2 * GB);
      expect(await changes()).toEqual([3 * GB, null]);
      await stored(25 * HOUR, 3 * GB);
      expect(await changes()).toEqual([2 * GB, null]);
      await stored(24 * HOUR - 60_000, 4 * GB);
      expect(await changes()).toEqual([1 * GB, null]);
    });

    it("over a week: from the reading nearest to 7 days ago, within 12 hours", async () => {
      await stored(7 * DAY + 12 * HOUR, 1 * GB);
      expect(await changes()).toEqual([null, 4 * GB]);
      await stored(7 * DAY - 11 * HOUR, 2 * GB);
      expect(await changes()).toEqual([null, 3 * GB]);
      await stored(7 * DAY + HOUR, 3 * GB);
      expect(await changes()).toEqual([null, 2 * GB]);
      await stored(7 * DAY - 20_000, 4 * GB);
      expect(await changes()).toEqual([null, 1 * GB]);
    });

    it("can be negative, and are each database's own", async () => {
      await stored(24 * HOUR, 7 * GB);
      await stored(24 * HOUR, 3 * GB, "SHARD_A");
      await stored(7 * DAY, 1 * GB, "SHARD_A");
      const report = await storageReport(env(), NOW);
      expect(report.map((d) => [d.database, d.day_change_bytes, d.week_change_bytes])).toEqual([
        ["DB", -2 * GB, null],
        ["SHARD_A", -2 * GB, 0],
      ]);
    });

    it("are measured from what the job itself stored a day and a week before", async () => {
      await watchDatabaseSizes(env(), NOW - 7 * DAY);
      sizes.DB = 5.5 * GB;
      await watchDatabaseSizes(env(), NOW - DAY);
      sizes.DB = 5.75 * GB;
      expect(await changes()).toEqual([0.25 * GB, 0.75 * GB]);
    });
  });

  describe("the daily report's part", () => {
    it("has each database's fresh size and the limit, the main one first", async () => {
      await watchDatabaseSizes(env(), NOW);
      sizes.DB = 5 * GB + 1;
      expect(await storageReport(env(), NOW)).toEqual([
        {
          database: "DB",
          size_bytes: 5 * GB + 1,
          max_bytes: 10 * GB,
          day_change_bytes: null,
          week_change_bytes: null,
          clear: { asked_at: null, cleared: 0, running: false, problem: null },
        },
        {
          database: "SHARD_A",
          size_bytes: 1 * GB,
          max_bytes: 10 * GB,
          day_change_bytes: null,
          week_change_bytes: null,
          clear: { asked_at: null, cleared: 0, running: false, problem: null },
        },
      ]);
    });

    it("leaves out a database that cannot be read, and fails when none can", async () => {
      sizes.DB = new Error("D1_ERROR: overloaded (test)");
      expect((await storageReport(env(), NOW)).map((d) => d.database)).toEqual(["SHARD_A"]);
      sizes.SHARD_A = new Error("D1_ERROR: overloaded (test)");
      await expect(storageReport(env(), NOW)).rejects.toThrow(/no database's size could be read/);
    });

    it("still gives the sizes when the readings cannot be read", async () => {
      await stored(24 * HOUR, 1 * GB);
      refused = /FROM database_sizes/;
      const [db] = await storageReport(env(), NOW);
      expect(db).toMatchObject({ size_bytes: 5 * GB, day_change_bytes: null, week_change_bytes: null });
    });

    const asked = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
    const ran: NightlyClear = {
      askedAt: asked(10),
      started: true,
      reason: null,
      cleared: 1_200,
      running: false,
      finishedAt: asked(9),
      stoppedReason: "finished",
    };
    const refusedStart: Partial<NightlyClear> = {
      askedAt: asked(10),
      started: false,
      reason: "a run is active",
      cleared: 0,
      running: false,
      finishedAt: null,
      stoppedReason: null,
    };

    it.each<[string, Partial<NightlyClear> | null | Error, unknown]>([
      ["ran to the end", ran, { asked_at: asked(10), cleared: 1_200, running: false, problem: null }],
      [
        "is still going",
        { ...ran, running: true, finishedAt: null, stoppedReason: null },
        { asked_at: asked(10), cleared: 1_200, running: true, problem: null },
      ],
      [
        "stopped early",
        { ...ran, stoppedReason: "lost: the page after rowid 100 found 1 cleared rows with no object" },
        {
          asked_at: asked(10),
          cleared: 1_200,
          running: false,
          problem: "stopped: lost: the page after rowid 100 found 1 cleared rows with no object",
        },
      ],
      [
        "did not start",
        refusedStart,
        { asked_at: asked(10), cleared: 0, running: false, problem: "did not start: a run is active" },
      ],
      [
        "was asked for just 26 hours ago",
        { ...ran, askedAt: asked(26) },
        { asked_at: asked(26), cleared: 1_200, running: false, problem: null },
      ],
      [
        "was not asked for last night",
        { ...ran, askedAt: asked(26.1) },
        { asked_at: asked(26.1), cleared: 1_200, running: false, problem: "did not run last night" },
      ],
      [
        "did not start the night before, and was not asked for since",
        { ...refusedStart, askedAt: asked(34) },
        { asked_at: asked(34), cleared: 0, running: false, problem: "did not run last night" },
      ],
      ["was never recorded", null, { asked_at: null, cleared: 0, running: false, problem: null }],
      ["is unknown: no answer", new Error("the walker is down (test)"), null],
    ])("says what the nightly clear did when it %s", async (_what, said, clear) => {
      nightly["chunk-mover:SHARD_A"] = said;
      const [db, a] = await storageReport(env(), NOW);
      expect(a.clear).toEqual(clear);
      // Each database has a walker of its own.
      expect(db.clear).toEqual({ asked_at: null, cleared: 0, running: false, problem: null });
    });

    it("takes a walker that answers with an error, or from before it kept this, for what it is", async () => {
      const status = (res: () => Response) =>
        env({ CHUNK_MOVER: { idFromName: (n: string) => n, get: () => ({ fetch: async () => res() }) } });
      const [refusing] = await storageReport(
        status(() => Response.json({ error: "this walker belongs to SHARD_A, not DB" }, { status: 409 })),
        NOW,
      );
      expect(refusing.clear).toBeNull();
      const [before] = await storageReport(
        status(() => Response.json({ active: false, dailyFrom: 9_000 })),
        NOW,
      );
      expect(before.clear).toEqual({ asked_at: null, cleared: 0, running: false, problem: null });
    });

    it("is in the report the cron builds, and is null there when the sizes cannot be read", async () => {
      const report = await buildDailyReport(env());
      expect(report.storage?.map((d) => [d.database, d.size_bytes, d.max_bytes])).toEqual([
        ["DB", 5 * GB, 10 * GB],
        ["SHARD_A", 1 * GB, 10 * GB],
      ]);

      sizes = { DB: new Error("D1_ERROR: overloaded (test)"), SHARD_A: new Error("D1_ERROR: overloaded (test)") };
      const without = await buildDailyReport(env());
      expect(without.storage).toBeNull();
      expect(without.totals).toEqual(report.totals);
      expect(errors).toContain("[daily-report] database sizes left out: no database's size could be read");
    });
  });

  describe("the alert", () => {
    it("goes out once at 90% and once at 95%, the way the report does", async () => {
      await stored(24 * HOUR, 8 * GB);
      sizes.DB = 9 * GB - 1;
      await watchDatabaseSizes(env(), NOW);
      expect(posts).toEqual([]);

      sizes.DB = 9 * GB;
      await watchDatabaseSizes(env(), NOW);
      expect(posts).toEqual([
        {
          url: `${APP_URL}/api/reports/daily`,
          auth: `Bearer ${SECRET}`,
          body: {
            generated_at: "2026-03-10T14:00:20.000Z",
            storage_alert: {
              database: "DB",
              size_bytes: 9 * GB,
              max_bytes: 10 * GB,
              percent: 90,
              day_change_bytes: 1 * GB,
            },
          },
        },
      ]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 90, sent_at: "2026-03-10 14:00:20" }]);

      sizes.DB = 9.5 * GB - 1;
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(sent()).toEqual(["DB 90"]);

      sizes.DB = 9.5 * GB;
      for (const later of [20 * 60_000, 30 * 60_000, 3 * DAY]) await watchDatabaseSizes(env(), NOW + later);
      expect(sent()).toEqual(["DB 90", "DB 95"]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 95, sent_at: "2026-03-10 14:20:20" }]);
    });

    it("is each database's own", async () => {
      sizes = { DB: 9.1 * GB, SHARD_A: 9.6 * GB };
      await watchDatabaseSizes(env(), NOW);
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(sent()).toEqual(["DB 90", "SHARD_A 95"]);
    });

    it("is one email, at 95%, for a database that passes both between two readings", async () => {
      sizes.DB = 9.7 * GB;
      await watchDatabaseSizes(env(), NOW);
      sizes.DB = 9.4 * GB;
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(sent()).toEqual(["DB 95"]);
    });

    it("comes again after the database was below 88%, and not before", async () => {
      sizes.DB = 9.1 * GB;
      await watchDatabaseSizes(env(), NOW);
      sizes.DB = 8.8 * GB;
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(await alerts()).toHaveLength(1);
      sizes.DB = 9.1 * GB;
      await watchDatabaseSizes(env(), NOW + 20 * 60_000);
      expect(sent()).toEqual(["DB 90"]);

      sizes.DB = 8.8 * GB - 1;
      await watchDatabaseSizes(env(), NOW + 30 * 60_000);
      expect(await alerts()).toEqual([]);
      sizes.DB = 9.1 * GB;
      await watchDatabaseSizes(env(), NOW + 40 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 90"]);
    });

    it("at 95% comes again after the database was below 93%, and not before", async () => {
      sizes.DB = 9.6 * GB;
      await watchDatabaseSizes(env(), NOW);
      sizes.DB = 9.3 * GB;
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      sizes.DB = 9.6 * GB;
      await watchDatabaseSizes(env(), NOW + 20 * 60_000);
      expect(sent()).toEqual(["DB 95"]);

      // Some room was made. That is no news at 90%, so nothing is sent.
      sizes.DB = 9.3 * GB - 1;
      for (const tick of [3, 4]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 95"]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 90, sent_at: "2026-03-10 14:00:20" }]);

      sizes.DB = 9.5 * GB;
      for (const tick of [5, 6]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 95", "DB 95"]);
    });

    it.each<[string, number | "throw"]>([
      ["is down", 503],
      ["does not know this alert yet", 400],
      ["cannot be reached", "throw"],
    ])("is tried again on the next run when the website %s", async (_why, status) => {
      sizes.DB = 9.1 * GB;
      answer = () => status;
      await watchDatabaseSizes(env(), NOW);
      expect(await alerts()).toEqual([]);
      expect(errors.some((m) => /^\[storage\] alert about DB failed: delivery failed: /.test(m))).toBe(true);
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      answer = () => 200;
      await watchDatabaseSizes(env(), NOW + 20 * 60_000);
      await watchDatabaseSizes(env(), NOW + 30 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 90", "DB 90"]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 90, sent_at: "2026-03-10 14:20:20" }]);
    });

    it("is tried again only after an hour when the website gave no answer in time, since it may have sent it", async () => {
      shortLimits();
      sizes.DB = 9.1 * GB;
      answer = (_alert, signal) => noAnswer(signal);
      for (const tick of [0, 1, 5]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 90"]);
      expect(errors).toEqual([
        "[storage] alert about DB failed: delivery failed: The operation was aborted due to timeout",
      ]);

      answer = () => 200;
      for (const tick of [6, 7]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 90"]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 90, sent_at: "2026-03-10 15:00:20" }]);
    });

    it("at 95% does not wait for one at 90% that got no answer", async () => {
      shortLimits();
      sizes.DB = 9.4 * GB;
      answer = (alert, signal) => (alert.percent === 90 ? noAnswer(signal) : 200);
      await watchDatabaseSizes(env(), NOW);
      sizes.DB = 9.5 * GB;
      for (const tick of [1, 2]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 95"]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 95, sent_at: "2026-03-10 14:10:20" }]);
    });

    it("is sent an hour later when the run that was sending it ended early, at 90% and at 95%", async () => {
      let start = NOW;
      for (const [size, level] of [[9.1, "DB 90"], [9.6, "DB 95"]] as const) {
        posts = [];
        sizes.DB = size * GB;
        await new Promise<void>((sending) => {
          answer = () => {
            sending();
            return noAnswer();
          };
          void watchDatabaseSizes(env(), start);
        });

        answer = () => 200;
        await watchDatabaseSizes(env(), start + 50 * 60_000);
        expect(sent()).toEqual([level]);
        for (const tick of [6, 7]) await watchDatabaseSizes(env(), start + tick * 10 * 60_000);
        expect(sent()).toEqual([level, level]);
        start += DAY;
      }
    });

    it("at 95% that fails leaves the 90% one as it was, not to be sent again", async () => {
      sizes.DB = 9.1 * GB;
      await watchDatabaseSizes(env(), NOW);
      const before = await alerts();
      sizes.DB = 9.6 * GB;
      answer = () => 503;
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(await alerts()).toEqual(before);

      sizes.DB = 9.1 * GB;
      answer = () => 200;
      await watchDatabaseSizes(env(), NOW + 20 * 60_000);
      sizes.DB = 9.6 * GB;
      await watchDatabaseSizes(env(), NOW + 30 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 95", "DB 95"]);
    });

    it("about one database that fails does not hold back another's", async () => {
      sizes = { DB: 9.1 * GB, SHARD_A: 9.1 * GB };
      answer = (a) => (a.database === "DB" ? 503 : 200);
      await watchDatabaseSizes(env(), NOW);
      expect(sent()).toEqual(["DB 90", "SHARD_A 90"]);
      expect((await alerts()).map((a) => a.binding)).toEqual(["SHARD_A"]);
    });

    it("goes out when the reading cannot be stored", async () => {
      sizes.DB = 9.1 * GB;
      refused = /\bdatabase_sizes\b/;
      await watchDatabaseSizes(env(), NOW);
      expect(sent()).toEqual(["DB 90"]);
      expect(posts[0].body.storage_alert.day_change_bytes).toBeNull();
      expect(errors).toContain("[storage] could not store the readings: D1_ERROR: refused (test)");
      refused = null;
      expect(await readings()).toEqual([]);
    });

    it("is sent once by two runs at once that both find it due", async () => {
      /** Two runs, neither of which claims the email before both have read that it is due. */
      const twoAtOnce = async (now: number) => {
        let claims = 0;
        let bothRead = () => {};
        const gate = new Promise<void>((resolve) => (bothRead = resolve));
        aroundClaim = async (claim) => {
          if (++claims === 2) bothRead();
          await gate;
          return claim();
        };
        await Promise.all([watchDatabaseSizes(env(), now), watchDatabaseSizes(env(), now + 1_000)]);
        expect(claims).toBe(2);
      };
      sizes.DB = 9.1 * GB;
      await twoAtOnce(NOW);
      expect(sent()).toEqual(["DB 90"]);
      expect(await alerts()).toHaveLength(1);

      sizes.DB = 9.6 * GB;
      await twoAtOnce(NOW + 10 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 95"]);
      expect(await alerts()).toHaveLength(1);
    });

    it("is not sent by a run that starts while another is sending it", async () => {
      sizes.DB = 9.1 * GB;
      let second: Promise<void> | null = null;
      answer = async () => {
        second ??= watchDatabaseSizes(env(), NOW + 1_000);
        await second;
        return 200;
      };
      await watchDatabaseSizes(env(), NOW);
      expect(second).not.toBeNull();
      expect(sent()).toEqual(["DB 90"]);
    });

    it("at 90% that fails late does not undo the 95% one a later run sent", async () => {
      sizes.DB = 9.1 * GB;
      answer = async (a) => {
        if (a.percent === 95) return 200;
        sizes.DB = 9.6 * GB;
        await watchDatabaseSizes(env(), NOW + 10 * 60_000);
        return 503;
      };
      await watchDatabaseSizes(env(), NOW);
      expect(sent()).toEqual(["DB 90", "DB 95"]);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 95, sent_at: "2026-03-10 14:10:20" }]);
    });

    it("at 90% that is sent late does not stand in for the 95% one a later run could not send", async () => {
      shortLimits();
      sizes.DB = 9.1 * GB;
      answer = async (alert, signal) => {
        if (alert.percent === 95) return noAnswer(signal);
        sizes.DB = 9.6 * GB;
        await watchDatabaseSizes(env(), NOW + 10 * 60_000);
        return 200;
      };
      await watchDatabaseSizes(env(), NOW);
      expect(await alerts()).toEqual([{ binding: "DB", percent: 95, sent_at: null }]);
      answer = () => 200;
      await watchDatabaseSizes(env(), NOW + HOUR + 10 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 95", "DB 95"]);
    });

    it("is tried again when the claim was written but its answer was lost", async () => {
      sizes.DB = 9.1 * GB;
      aroundClaim = async (claim) => {
        await claim();
        throw new Error("D1_ERROR: Network connection lost (test)");
      };
      await watchDatabaseSizes(env(), NOW);
      expect(posts).toEqual([]);
      expect(await alerts()).toEqual([]);
      aroundClaim = null;
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(sent()).toEqual(["DB 90"]);
    });

    it.each([
      ["90%", []],
      ["95%", ["DB 90"]],
    ])("at %s is not sent again because a run that did not get to send it failed", async (level, earlier) => {
      if (earlier.length > 0) {
        sizes.DB = 9.1 * GB;
        await watchDatabaseSizes(env(), NOW - HOUR);
      }
      sizes.DB = level === "90%" ? 9.1 * GB : 9.6 * GB;
      aroundClaim = async (claim) => {
        // Another run, begun in the same second, claims and sends it first;
        // then this one's answer is lost.
        aroundClaim = null;
        await watchDatabaseSizes(env(), NOW);
        await claim();
        throw new Error("D1_ERROR: Network connection lost (test)");
      };
      await watchDatabaseSizes(env(), NOW);
      expect(await alerts()).toEqual([
        { binding: "DB", percent: Number.parseInt(level), sent_at: "2026-03-10 14:00:20" },
      ]);
      await watchDatabaseSizes(env(), NOW + 10 * 60_000);
      expect(sent()).toEqual([...earlier, `DB ${Number.parseInt(level)}`]);
    });

    it("is sent an hour later when its claim could not be undone, and the log says so", async () => {
      sizes.DB = 9.1 * GB;
      refused = /DELETE FROM database_size_alerts/;
      answer = () => 503;
      await watchDatabaseSizes(env(), NOW);
      expect(errors).toEqual([
        "[storage] the 90% alert about DB may stay claimed for an hour: D1_ERROR: refused (test)",
        "[storage] alert about DB failed: delivery failed: 503 refused",
      ]);

      refused = null;
      answer = () => 200;
      await watchDatabaseSizes(env(), NOW + 50 * 60_000);
      expect(sent()).toEqual(["DB 90"]);
      await watchDatabaseSizes(env(), NOW + HOUR);
      expect(sent()).toEqual(["DB 90", "DB 90"]);
    });

    it("may be sent twice when it could not be recorded that it was sent, an hour apart", async () => {
      sizes.DB = 9.1 * GB;
      refused = /SET sent_at/;
      await watchDatabaseSizes(env(), NOW);
      expect(errors).toEqual([
        "[storage] the 90% email about DB is not on record, so it may be sent again: D1_ERROR: refused (test)",
      ]);

      refused = null;
      for (const tick of [5, 6, 7]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 90", "DB 90"]);
    });

    it("goes out once an hour while the main database is full and takes no claim", async () => {
      // A full database refuses every insert and update. Reads and deletes go on.
      refused = /^\s*(INSERT|UPDATE)\b/;
      sizes = { DB: 9.9 * GB, SHARD_A: 9.1 * GB };
      for (const tick of [0, 1, 5]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 95", "SHARD_A 90"]);
      for (const tick of [6, 7]) await watchDatabaseSizes(env(), NOW + tick * 10 * 60_000);
      expect(sent()).toEqual(["DB 95", "SHARD_A 90", "DB 95", "SHARD_A 90"]);
      expect(await alerts()).toEqual([]);
    });

    it("does not go out without a claim while the main database has room", async () => {
      refused = /INTO database_size_alerts/;
      sizes = { DB: 9.9 * GB - 1, SHARD_A: 10 * GB };
      await watchDatabaseSizes(env(), NOW);
      expect(posts).toEqual([]);
      expect(errors).toEqual([
        "[storage] alert about DB failed: D1_ERROR: refused (test)",
        "[storage] alert about SHARD_A failed: D1_ERROR: refused (test)",
      ]);
    });
  });

  describe("in the worker", () => {
    it("runs on the ten-minute cron, waits out a busy database, and runs none of the 03:00 jobs", async () => {
      sizes.SHARD_A = 9.1 * GB;
      turnedAway = 2;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await app.scheduled(
        { cron: "*/10 * * * *", scheduledTime: Date.now(), type: "scheduled", noRetry() {} } as unknown as ScheduledEvent,
        env(),
        ctx,
      );
      expect(sent()).toEqual(["SHARD_A 90"]);
      expect((await readings()).map(([binding, , size]) => [binding, size])).toEqual([
        ["DB", 5 * GB],
        ["SHARD_A", 9.1 * GB],
      ]);
      const logs = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
      expect([...logs, ...errors].filter((l) => l.includes("[cron]"))).toEqual([]);
      expect(errors).toEqual([]);
    });

    const get = async (path: string, bearer = ADMIN) => {
      const res = await app.fetch(
        new Request(`https://mcp.example.test${path}`, { headers: { Authorization: `Bearer ${bearer}` } }),
        env(),
        ctx,
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    it("GET /admin/database-sizes: what the report says, and the hourly readings of the last 8 days", async () => {
      expect((await get("/admin/database-sizes", "wrong")).status).toBe(401);

      const now = Date.now();
      const hour = (ago: number) => new Date(now - ago).toISOString().slice(0, 13).replace("T", " ") + ":00:00";
      const insert = (binding: string, ago: number, size: number) =>
        main
          .prepare("INSERT INTO database_sizes (binding, hour, size_bytes) VALUES (?, ?, ?)")
          .bind(binding, hour(ago), size)
          .run();
      await insert("SHARD_A", 24 * HOUR, 0.5 * GB);
      await insert("DB", 24 * HOUR, 4 * GB);
      await insert("DB", 7 * DAY, 3 * GB);
      await insert("DB", 8 * DAY + HOUR, 2 * GB);
      nightly["chunk-mover"] = new Error("the walker is down (test)");

      const res = await get("/admin/database-sizes");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        databases: [
          {
            database: "DB",
            size_bytes: 5 * GB,
            max_bytes: 10 * GB,
            day_change_bytes: 1 * GB,
            week_change_bytes: 2 * GB,
            clear: null,
          },
          {
            database: "SHARD_A",
            size_bytes: 1 * GB,
            max_bytes: 10 * GB,
            day_change_bytes: 0.5 * GB,
            week_change_bytes: null,
            clear: { asked_at: null, cleared: 0, running: false, problem: null },
          },
        ],
        readings: [
          { database: "DB", hour: hour(7 * DAY), size_bytes: 3 * GB },
          { database: "DB", hour: hour(24 * HOUR), size_bytes: 4 * GB },
          { database: "SHARD_A", hour: hour(24 * HOUR), size_bytes: 0.5 * GB },
        ],
      });
    });

    it("GET /admin/db-stats gives the same size and the same limit", async () => {
      // Like D1, Miniflare refuses the PRAGMAs, so neither may depend on them.
      expect((await get("/admin/db-stats?db=SHARD_A")).body).toEqual({
        size_bytes: 1 * GB,
        cap_bytes: D1_MAX_BYTES,
        pragma_error: expect.stringContaining("SQLITE_AUTH"),
        dbstat_error: expect.stringContaining("dbstat"),
      });
      expect(D1_MAX_BYTES).toBe(10_000_000_000);

      sizes.DB = new Error("D1_ERROR: broken (test)");
      expect((await get("/admin/db-stats")).body).toMatchObject({
        size_error: "D1_ERROR: broken (test)",
        cap_bytes: D1_MAX_BYTES,
      });
    });
  });
});
