import type { Env } from "../types.js";
import type { NightlyClear } from "./chunk-mover-do.js";
import { deliver, DeliveryError, describe } from "./report-delivery.js";
import { chunkMoverName, databaseBindings, databaseNamed } from "./shards.js";

/**
 * How full each D1 database is (engram#862).
 *
 * D1 allows 10 GB per database and does not raise it, and a database that
 * reaches the limit refuses every write, for every account in it. So the
 * job that runs every ten minutes reads the sizes, keeps one reading an
 * hour, and emails when a database passes 90% of the limit and again when
 * it passes 95% (watchDatabaseSizes). The daily report carries each size,
 * how it changed, and what the last nightly clear did (storageReport).
 *
 * D1 gives a database's size with the result of every query, so a reading
 * is one "SELECT 1", which reads no rows. The readings and the alerts of
 * every database are kept in the main one (migration 0061).
 */

/**
 * The most one D1 database can hold. Cloudflare writes "10 GB" without
 * saying which kind, so this is the smaller one: a warning can be early,
 * never late.
 */
export const D1_MAX_BYTES = 10_000_000_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The levels that send an email, in percent of the limit, highest first. */
const ALERT_LEVELS = [95, 90] as const;
/** Once a database is this many points below a level, a later rise past it is emailed again. */
const REARM_POINTS = 2;
/**
 * How long a run's claim on an email holds while nothing says that it was
 * sent. The run takes less than a minute, so by then it has ended early, or
 * the website gave no answer in time.
 */
const CLAIM_MS = HOUR_MS;
/** From this percent on, the main database is taken to be full when it refuses a claim. */
const FULL_PERCENT = 99;
/** How often the job runs (wrangler.toml). */
const RUN_EVERY_MS = 10 * 60_000;
const KEEP_READINGS_DAYS = 60;
const RECENT_READINGS_DAYS = 8;
/** The nightly job asks once a day; one that asked longer ago than this missed a night. */
const CLEAR_OVERDUE_MS = 26 * HOUR_MS;
/** Bounds a walker that does not answer, so the report does not wait on it. */
const WALKER_TIMEOUT_MS = 10_000;

/** One database in the daily report. Mirrored in engram-web. */
export interface StorageReport {
  /** Binding name: "DB" for the main database, "SHARD_A" and so on for the others. Main first. */
  database: string;
  size_bytes: number;
  /** D1_MAX_BYTES. */
  max_bytes: number;
  /** Change since the reading nearest to a day / a week ago; null when there is none. May be negative. */
  day_change_bytes: number | null;
  week_change_bytes: number | null;
  /** The last nightly clear of chunk text (engram#820); null when its walker did not answer. */
  clear: {
    /** ISO time the nightly job last asked for it; null when it has not been recorded yet. */
    asked_at: string | null;
    /** Rows it emptied; 0 when it did not start. */
    cleared: number;
    running: boolean;
    /** What went wrong, in a few words; null when it ran to the end, is still going, or was never recorded. */
    problem: string | null;
  } | null;
}

/** What engram-web turns into the email. Mirrored there. */
interface StorageAlert {
  database: string;
  size_bytes: number;
  max_bytes: number;
  percent: (typeof ALERT_LEVELS)[number];
  day_change_bytes: number | null;
}

export interface DatabaseSize {
  database: string;
  size_bytes: number;
}

export interface SizeReading extends DatabaseSize {
  /** The start of the UTC hour it is the first reading of, "YYYY-MM-DD HH:MM:SS". */
  hour: string;
}

/** One row of database_size_alerts (migration 0061). */
interface AlertRow {
  percent: number;
  claim: string;
  claimed_at: string;
  sent_at: string | null;
}

/** A time as SQLite's datetime() writes it. */
function sqlTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** The size of one database in bytes, as D1 gives it with every result. */
export async function databaseSize(db: D1Database): Promise<number> {
  const { meta } = await db.prepare("SELECT 1").all();
  if (!meta?.size_after) throw new Error("the answer carried no size");
  return meta.size_after;
}

function percentFull(size: DatabaseSize): number {
  return (size.size_bytes * 100) / D1_MAX_BYTES;
}

/**
 * The size of every database, the main one first. One that cannot be read
 * is logged and left out, so it does not hide the others.
 */
export async function readDatabaseSizes(env: Env): Promise<DatabaseSize[]> {
  const sizes = await Promise.all(
    databaseBindings(env).map(async (database) => {
      try {
        return [{ database, size_bytes: await databaseSize(databaseNamed(env, database)!) }];
      } catch (err) {
        console.error(`[storage] could not read the size of ${database}: ${describe(err)}`);
        return [];
      }
    }),
  );
  return sizes.flat();
}

/** Keeps the first reading of each hour, for 60 days. */
async function storeReadings(env: Env, sizes: DatabaseSize[], now: number): Promise<void> {
  const hour = sqlTime(now - (now % HOUR_MS));
  let stored = 0;
  for (const { database, size_bytes } of sizes) {
    const r = await env.DB.prepare("INSERT OR IGNORE INTO database_sizes (binding, hour, size_bytes) VALUES (?, ?, ?)")
      .bind(database, hour, size_bytes)
      .run();
    stored += r.meta.changes;
  }
  if (stored === 0) return;
  await env.DB.prepare("DELETE FROM database_sizes WHERE hour < ?")
    .bind(sqlTime(now - KEEP_READINGS_DAYS * DAY_MS))
    .run();
}

/** The stored readings of the last 8 days, by database, oldest first. */
export async function recentReadings(env: Env, now = Date.now()): Promise<SizeReading[]> {
  const res = await env.DB.prepare(
    "SELECT binding AS database, hour, size_bytes FROM database_sizes WHERE hour >= ? ORDER BY binding, hour",
  )
    .bind(sqlTime(now - RECENT_READINGS_DAYS * DAY_MS))
    .all<SizeReading>();
  return res.results ?? [];
}

/** Which stored reading a change is measured from: the nearest to `ago`, from `least` to `most` ago (ms). */
interface Span {
  ago: number;
  least: number;
  most: number;
}
const A_DAY: Span = { ago: DAY_MS, least: 22 * HOUR_MS, most: 28 * HOUR_MS };
const A_WEEK: Span = { ago: 7 * DAY_MS, least: 7 * DAY_MS - 12 * HOUR_MS, most: 7 * DAY_MS + 12 * HOUR_MS };

/**
 * How much a database has grown over a span; null when no reading is near
 * enough. Null too when the readings cannot be read: a size is worth
 * sending without its change.
 */
async function changeOver(env: Env, size: DatabaseSize, span: Span, now: number): Promise<number | null> {
  try {
    const then = await env.DB.prepare(
      `SELECT size_bytes FROM database_sizes
       WHERE binding = ? AND hour BETWEEN ? AND ?
       ORDER BY abs(unixepoch(hour) - ?) LIMIT 1`,
    )
      .bind(size.database, sqlTime(now - span.most), sqlTime(now - span.least), (now - span.ago) / 1000)
      .first<{ size_bytes: number }>();
    return then ? size.size_bytes - then.size_bytes : null;
  } catch (err) {
    console.error(`[storage] could not read how ${size.database} changed: ${describe(err)}`);
    return null;
  }
}

/** What the last nightly clear of a database did, from its walker; null when that does not answer. */
async function lastClear(env: Env, database: string, now: number): Promise<StorageReport["clear"]> {
  let nightly: NightlyClear | null;
  try {
    const walker = env.CHUNK_MOVER.get(env.CHUNK_MOVER.idFromName(chunkMoverName(database)));
    const res = await walker.fetch(`https://do/status?db=${encodeURIComponent(database)}`, {
      signal: AbortSignal.timeout(WALKER_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`it answered ${res.status}`);
    nightly = ((await res.json()) as { nightly?: NightlyClear | null }).nightly ?? null;
  } catch (err) {
    console.error(`[storage] no answer from the chunk walker of ${database}: ${describe(err)}`);
    return null;
  }
  if (!nightly) return { asked_at: null, cleared: 0, running: false, problem: null };
  return {
    asked_at: nightly.askedAt,
    cleared: nightly.cleared,
    running: nightly.running,
    problem: clearProblem(nightly, now),
  };
}

/** What went wrong, if anything. An old record comes first: whatever it says, last night was not asked for. */
function clearProblem(nightly: NightlyClear, now: number): string | null {
  if (now - Date.parse(nightly.askedAt) > CLEAR_OVERDUE_MS) return "did not run last night";
  if (!nightly.started) return `did not start: ${nightly.reason}`;
  if (nightly.running || nightly.stoppedReason === "finished") return null;
  return `stopped: ${nightly.stoppedReason}`;
}

/**
 * Every database for the daily report, the main one first, its size read
 * now. One whose size cannot be read is left out; throws when none can.
 */
export async function storageReport(env: Env, now = Date.now()): Promise<StorageReport[]> {
  const sizes = await readDatabaseSizes(env);
  if (sizes.length === 0) throw new Error("no database's size could be read");
  return Promise.all(
    sizes.map(async (size) => ({
      ...size,
      max_bytes: D1_MAX_BYTES,
      day_change_bytes: await changeOver(env, size, A_DAY, now),
      week_change_bytes: await changeOver(env, size, A_WEEK, now),
      clear: await lastClear(env, size.database, now),
    })),
  );
}

/**
 * One run of the ten-minute job: store a reading, then email about any
 * database that has passed a level. A failure is logged and stops nothing
 * else; a later run tries again.
 */
export async function watchDatabaseSizes(env: Env, now = Date.now()): Promise<void> {
  const sizes = await readDatabaseSizes(env);
  try {
    await storeReadings(env, sizes, now);
  } catch (err) {
    console.error(`[storage] could not store the readings: ${describe(err)}`);
  }
  const mainFull = sizes.some((size) => size.database === "DB" && percentFull(size) >= FULL_PERCENT);
  for (const size of sizes) {
    try {
      await alertWhenNearlyFull(env, size, mainFull, now);
    } catch (err) {
      console.error(`[storage] alert about ${size.database} failed: ${describe(err)}`);
    }
  }
}

/**
 * Emails once for each level a database passes, and only about the higher
 * one when it passes both at once. A level counts as emailed until the
 * database is REARM_POINTS below it.
 */
async function alertWhenNearlyFull(env: Env, size: DatabaseSize, mainFull: boolean, now: number): Promise<void> {
  const { database, size_bytes } = size;
  const percent = percentFull(size);
  const before = await env.DB.prepare(
    "SELECT percent, claim, claimed_at, sent_at FROM database_size_alerts WHERE binding = ?",
  )
    .bind(database)
    .first<AlertRow>();

  // The highest level that still counts as emailed at this size; 0 for none.
  const counts = ALERT_LEVELS.find((l) => percent >= l - REARM_POINTS) ?? 0;
  if (before && before.percent > counts) {
    const rearm = counts
      ? env.DB.prepare("UPDATE database_size_alerts SET percent = ? WHERE binding = ?").bind(counts, database)
      : env.DB.prepare("DELETE FROM database_size_alerts WHERE binding = ?").bind(database);
    await rearm.run();
    return;
  }

  const level = ALERT_LEVELS.find((l) => percent >= l);
  if (!level) return;
  // Emailed already, or claimed within the hour.
  const holds = before && (before.sent_at !== null || before.claimed_at > sqlTime(now - CLAIM_MS));
  if (holds && before.percent >= level) return;

  const alert: StorageAlert = {
    database,
    size_bytes,
    max_bytes: D1_MAX_BYTES,
    percent: level,
    day_change_bytes: await changeOver(env, size, A_DAY, now),
  };
  await sendAlert(env, alert, before, mainFull, now);
}

/**
 * Claims an alert, emails it and records that it was sent. `before` is the
 * database's row as it was when the alert was found due.
 */
async function sendAlert(
  env: Env,
  alert: StorageAlert,
  before: AlertRow | null,
  mainFull: boolean,
  now: number,
): Promise<void> {
  const { database, percent } = alert;
  const claim = crypto.randomUUID();
  try {
    try {
      // Claimed before it is sent, in one statement that writes only while
      // the row is still as it was, so two runs at once send one email.
      const claimed = await env.DB.prepare(
        `INSERT INTO database_size_alerts (binding, percent, claim, claimed_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (binding) DO UPDATE SET percent = ?2, claim = ?3, claimed_at = ?4, sent_at = NULL
         WHERE database_size_alerts.claim = ?5`,
      )
        .bind(database, percent, claim, sqlTime(now), before?.claim ?? null)
        .run();
      if (claimed.meta.changes === 0) return;
    } catch (err) {
      // A full main database refuses the claim too, just when someone has
      // to know. The clock stands in for it: the first run of each hour
      // sends without one.
      if (!mainFull || now % HOUR_MS >= RUN_EVERY_MS) throw err;
    }
    await deliver(env, { generated_at: new Date(now).toISOString(), storage_alert: alert });
  } catch (err) {
    // After a timeout the email may have gone out all the same, so the
    // claim stays, and the next try is in an hour.
    if (err instanceof DeliveryError && err.timedOut) throw err;
    // Not sent, or the claim's own answer was lost: put the row back as it
    // was, so the next run tries again. Only this run's claim is undone,
    // never one that another run has made.
    const undo = before
      ? env.DB.prepare(
          `UPDATE database_size_alerts SET percent = ?, claim = ?, claimed_at = ?, sent_at = ?
           WHERE binding = ? AND claim = ?`,
        ).bind(before.percent, before.claim, before.claimed_at, before.sent_at, database, claim)
      : env.DB.prepare("DELETE FROM database_size_alerts WHERE binding = ? AND claim = ?").bind(database, claim);
    await undo.run().catch((e: unknown) => {
      console.error(`[storage] the ${percent}% alert about ${database} may stay claimed for an hour: ${describe(e)}`);
    });
    throw err;
  }

  console.log(`[storage] ${database} is at ${percentFull(alert).toFixed(1)}% of D1's limit; emailed at ${percent}%`);
  await env.DB.prepare("UPDATE database_size_alerts SET sent_at = ? WHERE binding = ? AND claim = ?")
    .bind(sqlTime(now), database, claim)
    .run()
    .catch((err: unknown) => {
      console.error(`[storage] the ${percent}% email about ${database} is not on record, so it may be sent again: ${describe(err)}`);
    });
}
