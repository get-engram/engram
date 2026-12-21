import { getMaxChunkRowid } from "@getengram/db";
import {
  ChunkRestoreError,
  CLEAR_PAGE,
  emptyCounts,
  runChunkClearBatch,
  runChunkMoverBatch,
  runOrphanSweepBatch,
  type ChunkMoverCounts,
  type ChunkMoverMode,
} from "./chunk-mover.js";
import { withD1Retry } from "./resilient-d1.js";
import { databaseNamed } from "./shards.js";
import type { Env } from "../types.js";

/**
 * ChunkMoverDO — runs the engram#384 chunk job (chunk-mover.ts) over the
 * whole table, or one organization, as self-rescheduling alarms. One named
 * instance per database (chunkMoverName: "chunk-mover" for the main one,
 * "chunk-mover:SHARD_X" for a shard, engram#394), one run at a time each;
 * the cursor and counts live in durable storage, so it survives deploys and
 * restarts. Every request names the database (?db=, the main one when
 * absent); an instance keeps the first one it was given and refuses others,
 * since its rowids mean nothing in another database. The orphan sweep runs
 * only on the main database's instance: it asks every database already.
 *
 * Paced for a database that runs one statement at a time (engram#552): a
 * few pages per alarm, each a bounded rowid-range read (or, for orphans,
 * one bucket listing and primary-key lookups), then a pause before the next
 * alarm, backing off on errors and stopping after a run of them.
 *
 * Control via fetch (behind /admin/chunk-mover/*):
 *   POST /start {mode: "copy"|"verify", org?, start?, repair?, force?}
 *   POST /start {mode: "clear", maxClears, org?, start?, force?}
 *   POST /start {mode: "orphans", delete?, maxDeletes?, force?}
 *   POST /daily — the nightly clear (engram#820), see below
 *   POST /arrived?from=<rowid> — a move brought rows in from there on (engram#394)
 *   POST /stop
 *   GET  /status
 *
 * A clear run must name `maxClears`, the most rows it may clear, so the
 * clear can roll out in steps: a few rows of one organization, then more.
 * It walks only the rows that existed when it started (up to `upto`, the
 * highest rowid then) and stops when it has cleared maxClears rows; resume
 * with `start` set to the stopped run's `cur`. It also stops at the first
 * page that finds a cleared row with no object (`lost`) each time it looks
 * (LOST_LOOKS), and when it could not give a row its text back
 * (ChunkRestoreError): either means some text may exist nowhere, and nothing
 * more is cleared until that is understood.
 *
 * A verify run with `repair` rewrites the copies that are missing or differ
 * from their rows, and rebuilds each lost row's text from its messages
 * (engram#567), counting the row in `lost` when found and in `rebuilt`
 * once written back. After a clear stops on `lost`, run one: when it has
 * rebuilt every lost row and a plain verify finds none, the cause can be
 * looked at with nothing missing.
 *
 * An orphans run reports unless `delete` is true, and a deleting run must
 * name `maxDeletes`, the most objects it may remove — set it from a report
 * run's `orphans`. A page whose orphans would pass it deletes nothing and
 * stops the run.
 */

/**
 * The nightly clear (engram#820). Saves put each new chunk's text in R2
 * already; only a clear empties the D1 copy, so without one D1 keeps
 * growing at the full rate. POST /daily starts a clear across every
 * organization from `dailyFrom`: just below the first row that the last
 * clear across every organization left as too new to clear, or that
 * clear's ceiling when it left none. A move that brings an organization in
 * lowers it to the first of its rows (/arrived). It starts nothing
 * before such a clear has finished on the main database (rows below that
 * point may have no copy yet), while another run is active, or after a
 * clear stopped because some text might exist nowhere — a person looks at
 * that first. A shard needs no such run first (engram#864): moves began
 * after every older row had been given its copy, so its first nightly
 * clear starts at its first row.
 *
 * GET /status gives what the last POST /daily did as `nightly`, whatever
 * has run since, and the daily report carries it (engram#862): a clear that
 * does not start, night after night, shows nowhere else. A POST /daily that
 * finds the clear of an earlier one still going leaves that one's record.
 */
const DAILY_MAX_CLEARS = 300_000;
/** A clear that stopped like this is never followed by a nightly one. */
const UNSAFE_STOP = /^(lost|restore failed)/;
/** What a run that an operator ended with /stop says. */
const STOPPED_BY_ADMIN = "stopped by admin";

const BATCHES_PER_ALARM = 4;
const REARM_MS = 750;
const MAX_BACKOFF_MS = 60_000;
const MAX_CONSECUTIVE_ERRORS = 50;
/**
 * A delete removes a chunk's object first and its row last, so a clear that
 * reads the row in between finds a cleared row with no object. Nothing is
 * lost: the row is about to go. So a page with such rows is read again after
 * a pause, and only the last of these looks stops the run.
 */
const LOST_LOOKS = 3;
const LOST_RECHECK_MS = 60_000;
const MAX_SAMPLES = 20;
/** Upper bound on an orphans run's maxDeletes. */
const MAX_DELETES_LIMIT = 100_000;
/** Upper bound on a clear run's maxClears. */
const MAX_CLEARS_LIMIT = 10_000_000;

export interface ChunkMoverState extends ChunkMoverCounts {
  runId: string;
  /** The database walked (engram#394); absent on runs from before, which walked the main one. */
  db?: string;
  mode: ChunkMoverMode;
  org: string | null;
  repair: boolean;
  /** copy, verify, clear: last rowid done. */
  cur: number;
  /** clear: the highest rowid when the run started; the walk stops there. */
  upto: number | null;
  /**
   * clear: the lowest rowid of a row this run left for a later one: written
   * inside the settle window, or still being copied in by a move. Null or
   * absent when it has met none. The next nightly clear has to start below
   * it (engram#820).
   */
  firstYoung?: number | null;
  /** clear: looks so far at the page after `cur` that found cleared rows with no object. */
  lostLooks?: number;
  /** clear: most rows the run may clear. */
  maxClears: number;
  /** orphans: last object key done; null before the first page. */
  listAfter: string | null;
  /** orphans: delete what the sweep finds (report only otherwise). */
  deleteOrphans: boolean;
  /** orphans: most objects the run may delete. */
  maxDeletes: number;
  active: boolean;
  startedAt: string;
  finishedAt: string | null;
  stoppedReason: string | null;
  batches: number;
  errors: number;
  consecutiveErrors: number;
  lastError: string | null;
  /** First problem chunk ids (copy, verify, clear) or object keys (orphans) seen — ids only, never text. */
  samples: string[];
}

/** The last nightly clear, as GET /status gives it. */
export interface NightlyClear {
  /** When the nightly job asked for it (ISO 8601). */
  askedAt: string;
  started: boolean;
  /** Why it did not start; null when it did. */
  reason: string | null;
  /** Rows cleared so far; 0 when it did not start. */
  cleared: number;
  running: boolean;
  finishedAt: string | null;
  /** Why the run ended, "finished" included; null while it runs, and when it did not start. */
  stoppedReason: string | null;
}

/** The same, as stored. `cleared` and what follows are the run's own until another run replaces it (keepNightly). */
interface StoredNightly extends Omit<NightlyClear, "running"> {
  /** The run it started; null when it started none. */
  runId: string | null;
}

interface StartBody {
  mode?: unknown;
  org?: unknown;
  start?: unknown;
  repair?: unknown;
  delete?: unknown;
  maxDeletes?: unknown;
  maxClears?: unknown;
  force?: unknown;
}

export interface StartOptions {
  mode: ChunkMoverMode;
  org: string | null;
  start: number;
  repair: boolean;
  deleteOrphans: boolean;
  maxDeletes: number;
  maxClears: number;
  force: boolean;
}

/** Local copy of index.ts's wrapper — importing index here would cycle. */
function resilient(env: Env): Env {
  return env?.DB ? { ...env, DB: withD1Retry(env.DB) } : env;
}

export function parseStart(body: StartBody): StartOptions | string {
  if (body.mode === "orphans") return parseOrphansStart(body);
  if (body.mode !== "copy" && body.mode !== "verify" && body.mode !== "clear") {
    return 'mode must be "copy", "verify", "clear" or "orphans"';
  }
  if (body.delete !== undefined || body.maxDeletes !== undefined) return "delete and maxDeletes apply to orphans only";
  let maxClears = 0;
  if (body.mode === "clear") {
    if (
      typeof body.maxClears !== "number" ||
      !Number.isSafeInteger(body.maxClears) ||
      body.maxClears < 1 ||
      body.maxClears > MAX_CLEARS_LIMIT
    ) {
      return `clear needs maxClears, an integer from 1 to ${MAX_CLEARS_LIMIT}: the most rows this run may clear`;
    }
    maxClears = body.maxClears;
  } else if (body.maxClears !== undefined) {
    return "maxClears applies to clear only";
  }
  let org: string | null = null;
  if (body.org !== undefined && body.org !== null) {
    if (typeof body.org !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.org)) return "org must be an organization id";
    org = body.org;
  }
  let start = 0;
  if (body.start !== undefined) {
    if (typeof body.start !== "number" || !Number.isSafeInteger(body.start) || body.start < 0) {
      return "start must be a non-negative integer rowid";
    }
    start = body.start;
  }
  if (body.repair !== undefined && typeof body.repair !== "boolean") return "repair must be a boolean";
  if (body.repair === true && body.mode !== "verify") return "repair applies to verify only";
  return {
    mode: body.mode,
    org,
    start,
    repair: body.repair === true,
    deleteOrphans: false,
    maxDeletes: 0,
    maxClears,
    force: body.force === true,
  };
}

/**
 * The sweep lists the whole bucket — keys are not grouped by organization —
 * so org and start do not apply, and it never writes a copy, so repair does
 * not either. Refused rather than ignored: an operator who passes org
 * expects a run limited to it.
 */
function parseOrphansStart(body: StartBody): StartOptions | string {
  if (body.org !== undefined || body.start !== undefined || body.repair !== undefined) {
    return "org, start and repair do not apply to orphans: the sweep lists the whole bucket";
  }
  if (body.maxClears !== undefined) return "maxClears applies to clear only";
  if (body.delete !== undefined && typeof body.delete !== "boolean") return "delete must be a boolean";
  const deleteOrphans = body.delete === true;
  let maxDeletes = 0;
  if (deleteOrphans) {
    if (
      typeof body.maxDeletes !== "number" ||
      !Number.isSafeInteger(body.maxDeletes) ||
      body.maxDeletes < 1 ||
      body.maxDeletes > MAX_DELETES_LIMIT
    ) {
      return `delete needs maxDeletes, an integer from 1 to ${MAX_DELETES_LIMIT}: the most objects this run may remove (take it from a report run's orphans)`;
    }
    maxDeletes = body.maxDeletes;
  } else if (body.maxDeletes !== undefined) {
    return "maxDeletes applies only with delete: true";
  }
  return {
    mode: "orphans",
    org: null,
    start: 0,
    repair: false,
    deleteOrphans,
    maxDeletes,
    maxClears: 0,
    force: body.force === true,
  };
}

export class ChunkMoverDO {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private s: ChunkMoverState | null = null;
  private loaded = false;
  /** The database this instance walks, once known; "DB" when never told otherwise. */
  private binding = "DB";

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    // Constructed straight from the module export, so it never passes
    // through index.ts's wrappers; opt in to the D1 retry like DrainerDO.
    this.env = resilient(env);
  }

  private async current(): Promise<ChunkMoverState | null> {
    if (!this.loaded) {
      this.s = ((await this.state.storage.get("s")) as ChunkMoverState | undefined) ?? null;
      const db = await this.state.storage.get("db");
      if (typeof db === "string") this.binding = db;
      this.loaded = true;
    }
    return this.s;
  }

  private async save(s: ChunkMoverState): Promise<void> {
    this.s = s;
    await this.state.storage.put("s", s);
  }

  /** The database this instance walks, or null when the worker no longer binds it. */
  private database(): D1Database | null {
    const db = databaseNamed(this.env, this.binding);
    return db && this.binding !== "DB" ? withD1Retry(db) : db;
  }

  /**
   * Holds the instance to the database a request names. The first request
   * that names a shard fixes it; the main database's instance never stores
   * one, so its state from before engram#394 carries on unchanged.
   */
  private async claim(asked: string): Promise<Response | null> {
    if (asked === this.binding) return null;
    const stored = await this.state.storage.get("db");
    if (stored !== undefined || this.s !== null) {
      return Response.json({ error: `this walker belongs to ${this.binding}, not ${asked}` }, { status: 409 });
    }
    if (!databaseNamed(this.env, asked)) {
      return Response.json({ error: `unknown or unbound database: ${asked}` }, { status: 400 });
    }
    this.binding = asked;
    await this.state.storage.put("db", asked);
    return null;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const s = await this.current();
    const refused = await this.claim(url.searchParams.get("db") ?? "DB");
    if (refused) return refused;

    if (req.method === "POST" && url.pathname === "/start") {
      let body: StartBody;
      try {
        body = (await req.json()) as StartBody;
      } catch {
        return Response.json({ error: "body must be JSON" }, { status: 400 });
      }
      const parsed = parseStart(body ?? {});
      if (typeof parsed === "string") return Response.json({ error: parsed }, { status: 400 });
      if (parsed.mode === "orphans" && this.binding !== "DB") {
        return Response.json(
          { error: "orphans runs on the main database's walker: the sweep asks every database already" },
          { status: 400 },
        );
      }
      if (s?.active && !parsed.force) {
        return Response.json({ error: "a run is active; stop it or pass force", status: s }, { status: 409 });
      }
      return this.begin(parsed);
    }

    if (req.method === "POST" && url.pathname === "/daily") {
      const askedAt = new Date().toISOString();
      const record = (ask: Pick<StoredNightly, "started" | "reason" | "runId">) =>
        this.state.storage.put<StoredNightly>("nightly", {
          askedAt,
          ...ask,
          cleared: 0,
          finishedAt: null,
          stoppedReason: null,
        });
      const refuse = async (reason: string) => {
        // Asked twice in one night, the second ask finds the clear that the
        // first one started. That is still the last clear: its record stays.
        const last = await this.state.storage.get<StoredNightly>("nightly");
        if (!s?.active || last?.runId !== s.runId) await record({ started: false, reason, runId: null });
        return Response.json({ started: false, reason });
      };
      if (s?.active) return refuse("a run is active");
      if (s?.mode === "clear" && s.stoppedReason && UNSAFE_STOP.test(s.stoppedReason)) {
        return refuse(`the last clear stopped: ${s.stoppedReason}`);
      }
      // A shard that was never cleared starts at its first row, unless an
      // operator stopped its clear: then starting again is up to them.
      const stopped = s?.mode === "clear" && s.stoppedReason === STOPPED_BY_ADMIN;
      const from = (await this.state.storage.get("dailyFrom")) ?? (this.binding === "DB" || stopped ? undefined : 0);
      if (typeof from !== "number") {
        const reason = "no clear across every organization has finished yet";
        return refuse(stopped ? `${reason}, and the last one was ${s.stoppedReason}` : reason);
      }
      const res = await this.begin({
        mode: "clear",
        org: null,
        start: from,
        repair: false,
        deleteOrphans: false,
        maxDeletes: 0,
        maxClears: DAILY_MAX_CLEARS,
        force: false,
      });
      // begin answers with an error when it started nothing; otherwise the
      // run it started is the current one.
      if (res.ok) {
        await record({ started: true, reason: null, runId: this.s?.runId ?? null });
      } else {
        const { error } = (await res.clone().json()) as { error: string };
        await record({ started: false, reason: error, runId: null });
      }
      return res;
    }

    if (req.method === "POST" && url.pathname === "/arrived") {
      const from = Number(url.searchParams.get("from"));
      if (!Number.isSafeInteger(from) || from < 1) {
        return Response.json({ error: "from must be a rowid" }, { status: 400 });
      }
      const stored = await this.state.storage.get("dailyFrom");
      if (typeof stored === "number" && stored >= from) await this.state.storage.put("dailyFrom", from - 1);
      // A clear that is going sets the next start when it finishes.
      if (s?.active && s.mode === "clear" && (s.firstYoung == null || s.firstYoung > from)) {
        s.firstYoung = from;
        await this.save(s);
      }
      return Response.json({ dailyFrom: (await this.state.storage.get("dailyFrom")) ?? null });
    }

    if (req.method === "POST" && url.pathname === "/stop") {
      if (!s) return Response.json({ stopped: false, reason: "never started" });
      if (s.active) {
        s.active = false;
        s.stoppedReason = STOPPED_BY_ADMIN;
        s.finishedAt = new Date().toISOString();
        await this.save(s);
      }
      await this.state.storage.deleteAlarm();
      return Response.json({ stopped: true, ...s });
    }

    if (req.method === "GET" && url.pathname === "/status") {
      const alarm = await this.state.storage.getAlarm();
      const dailyFrom = (await this.state.storage.get("dailyFrom")) ?? null;
      return Response.json({
        ...(s ?? { active: false, never_started: true }),
        db: this.binding,
        alarmSet: alarm !== null,
        dailyFrom,
        nightly: await this.nightly(),
      });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  }

  /** The last nightly clear and what has come of it; null before the first one recorded. */
  private async nightly(): Promise<NightlyClear | null> {
    const stored = await this.state.storage.get<StoredNightly>("nightly");
    if (!stored) return null;
    const { runId, ...n } = stored;
    const s = this.s;
    if (s?.runId !== runId) return { ...n, running: false };
    return { ...n, cleared: s.cleared, running: s.active, finishedAt: s.finishedAt, stoppedReason: s.stoppedReason };
  }

  /** Another run is about to replace the current one: if that is the nightly run, keep what came of it. */
  private async keepNightly(): Promise<void> {
    const stored = await this.state.storage.get<StoredNightly>("nightly");
    const s = this.s;
    if (!stored || s?.runId !== stored.runId) return;
    await this.state.storage.put<StoredNightly>("nightly", {
      ...stored,
      cleared: s.cleared,
      // Not over yet: a forced start is what ends it.
      finishedAt: s.finishedAt ?? new Date().toISOString(),
      stoppedReason: s.stoppedReason ?? "replaced by another run",
    });
  }

  /** Starts a run from validated options (/start and /daily). */
  private async begin(o: StartOptions): Promise<Response> {
    // A clear walks only the rows there now: each row it clears moves
    // above all of them (clearChunkTexts), and rows saved after the start
    // are inside the settle window anyway.
    const db = this.database();
    if (!db) return Response.json({ error: `unknown or unbound database: ${this.binding}` }, { status: 400 });
    let upto: number | null = null;
    if (o.mode === "clear") {
      try {
        upto = await getMaxChunkRowid(db);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return Response.json({ error: `could not read the highest rowid: ${message}` }, { status: 503 });
      }
    }
    const next: ChunkMoverState = {
      ...emptyCounts(),
      runId: crypto.randomUUID(),
      db: this.binding,
      mode: o.mode,
      org: o.org,
      repair: o.repair,
      cur: o.start,
      upto,
      firstYoung: null,
      maxClears: o.maxClears,
      listAfter: null,
      deleteOrphans: o.deleteOrphans,
      maxDeletes: o.maxDeletes,
      active: true,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      stoppedReason: null,
      batches: 0,
      errors: 0,
      consecutiveErrors: 0,
      lastError: null,
      samples: [],
    };
    await this.keepNightly();
    await this.save(next);
    await this.state.storage.setAlarm(Date.now() + 100);
    return Response.json({ started: true, ...next });
  }

  async alarm(): Promise<void> {
    const s = await this.current();
    if (!s?.active) return;
    // A /stop or a forced /start can arrive while a page is in flight (the
    // object takes requests during I/O). Both replace or deactivate this.s;
    // re-check after every page and never write over them.
    const runId = s.runId;
    const live = () => this.s !== null && this.s.runId === runId && this.s.active;
    const db = this.database();
    if (!db) {
      // The binding was removed while a run was going: stop, never walk
      // another database with this one's cursor.
      s.active = false;
      s.finishedAt = new Date().toISOString();
      s.stoppedReason = `database ${this.binding} is no longer bound; start the run again`;
      await this.save(s);
      return;
    }
    // The pages walk the main database unless told otherwise.
    const on = this.binding === "DB" ? {} : { on: { binding: this.binding, db } };

    for (let i = 0; i < BATCHES_PER_ALARM; i++) {
      try {
        // Set when this page ends the run for a reason of its own.
        let halted = false;
        let done: boolean;
        let counts: ChunkMoverCounts;
        let problems: string[];
        if (s.mode === "orphans") {
          const left = Math.max(0, s.maxDeletes - (s.orphansRemoved ?? 0));
          const b = await runOrphanSweepBatch(this.env, {
            after: s.listAfter,
            deleteOrphans: s.deleteOrphans,
            deleteBudget: left,
          });
          if (!live()) {
            // The page's deletes happened; only its counts go with it. Say
            // so, or those removals would be in no count anywhere.
            if (b.orphansRemoved > 0) {
              console.log(
                `[chunk-mover] orphans run ${runId} ended while a page was in flight; ` +
                  `that page removed ${b.orphansRemoved} orphaned objects, which are not in the run's counts`,
              );
            }
            return;
          }
          if (b.capped) {
            halted = true;
            s.stoppedReason =
              `delete cap: the page after ${position(s)} has ${b.orphans} orphans and ${left} of maxDeletes ${s.maxDeletes} ` +
              `are left; nothing on that page was deleted`;
          }
          s.listAfter = b.nextAfterKey;
          ({ done, problems } = b);
          counts = b;
        } else if (s.mode === "clear") {
          // Only a run /start set up has both its ceiling and its cap; a
          // stored run without them is stopped, never walked.
          const upto = s.upto;
          const setUp = typeof upto === "number" && Number.isSafeInteger(s.maxClears);
          // Never read more rows than the run may still clear, so a page
          // cannot take it past maxClears.
          const left = setUp ? Math.max(0, s.maxClears - (s.cleared ?? 0)) : 0;
          if (typeof upto !== "number" || left === 0) {
            s.active = false;
            s.finishedAt = new Date().toISOString();
            s.stoppedReason = setUp
              ? `clear cap: cleared ${s.cleared ?? 0} rows, the maxClears of this run; resume with start ${s.cur}`
              : "clear run has no upto or maxClears; start it again";
            await this.save(s);
            break;
          }
          const b = await runChunkClearBatch(this.env, {
            after: s.cur,
            upto,
            org: s.org,
            limit: Math.min(CLEAR_PAGE, left),
            ...on,
          });
          if (!live()) {
            // The page's clears happened; only its counts go with it.
            if (b.cleared > 0 || b.restored > 0) {
              console.log(
                `[chunk-mover] clear run ${runId} ended while a page was in flight; ` +
                  `that page cleared ${b.cleared} and restored ${b.restored} rows, which are not in the run's counts`,
              );
            }
            return;
          }
          s.lostLooks = b.lost > 0 ? (s.lostLooks ?? 0) + 1 : 0;
          if (b.lost > 0 && s.lostLooks < LOST_LOOKS) {
            // The page is read again. What it cleared has moved past the
            // ceiling and will not be on it, so count that now.
            for (const k of ["cleared", "restored"] as const) s[k] = (s[k] ?? 0) + b[k];
            s.scanned += b.cleared + b.restored;
            s.batches++;
            s.consecutiveErrors = 0;
            if (b.firstYoung !== undefined && (s.firstYoung == null || b.firstYoung < s.firstYoung)) {
              s.firstYoung = b.firstYoung;
            }
            console.warn(
              `[chunk-mover] the page after ${position(s)} found ${b.lost} cleared rows with no object; ` +
                `looking again in ${LOST_RECHECK_MS / 1000}s`,
            );
            await this.save(s);
            await this.state.storage.setAlarm(Date.now() + LOST_RECHECK_MS);
            return;
          }
          if (b.lost > 0) {
            halted = true;
            s.stoppedReason =
              `lost: the page after ${position(s)} found ${b.lost} cleared rows with no object ` +
              `${LOST_LOOKS} times, a minute apart (their ids are in samples); clearing stopped`;
          }
          s.cur = b.nextAfter;
          if (b.firstYoung !== undefined && (s.firstYoung == null || b.firstYoung < s.firstYoung)) {
            s.firstYoung = b.firstYoung;
          }
          ({ done, problems } = b);
          counts = b;
        } else {
          const b = await runChunkMoverBatch(this.env, {
            mode: s.mode,
            org: s.org,
            after: s.cur,
            repair: s.repair,
            ...on,
          });
          if (!live()) return;
          s.cur = b.nextAfter;
          ({ done, problems } = b);
          counts = b;
        }
        // `?? 0`: a run started before a count existed has no such field in
        // storage, and undefined + n would poison it with NaN.
        for (const k of Object.keys(emptyCounts()) as Array<keyof ChunkMoverCounts>) {
          s[k] = (s[k] ?? 0) + counts[k];
        }
        for (const id of problems) if (s.samples.length < MAX_SAMPLES) s.samples.push(id);
        s.batches++;
        s.consecutiveErrors = 0;
        if (halted || done) {
          s.active = false;
          s.finishedAt = new Date().toISOString();
          if (!halted) s.stoppedReason = "finished";
        }
        // A clear across every organization that reached its ceiling has
        // dealt with every row below it, except the rows it left for a
        // later run (firstYoung). The nightly clear starts just below the
        // first of those, or at the ceiling when there was none. Starting
        // at the ceiling regardless left every day's rows behind for good:
        // a night's rows are all less than a day old when that night's
        // clear walks them (engram#820).
        const full = !halted && done && s.mode === "clear" && s.org === null && typeof s.upto === "number";
        if (full) {
          const stored = await this.state.storage.get("dailyFrom");
          const prev = typeof stored === "number" ? stored : 0;
          const young = typeof s.firstYoung === "number" ? s.firstYoung - 1 : null;
          // It only moves back for a row known to be waiting below it.
          const next = young !== null ? Math.min(young, Math.max(prev, s.upto as number)) : Math.max(prev, s.upto as number);
          await this.state.storage.put("dailyFrom", next);
        }
        await this.save(s);
        if (!s.active) break;
      } catch (err) {
        if (!live()) return;
        s.errors++;
        s.consecutiveErrors++;
        s.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        console.error(`[chunk-mover] page after ${position(s)} failed (${s.consecutiveErrors} in a row): ${s.lastError}`);
        if (err instanceof ChunkRestoreError) {
          for (const id of err.chunkIds) if (s.samples.length < MAX_SAMPLES) s.samples.push(id);
          s.active = false;
          s.finishedAt = new Date().toISOString();
          s.stoppedReason =
            `restore failed after ${position(s)}: ${err.chunkIds.length} cleared rows whose objects went missing ` +
            `or changed could not be given their text back (their ids are in samples); clearing stopped`;
        } else if (s.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          s.active = false;
          s.finishedAt = new Date().toISOString();
          s.stoppedReason = `stopped after ${MAX_CONSECUTIVE_ERRORS} consecutive errors`;
        }
        await this.save(s);
        break;
      }
    }

    if (!live()) {
      const counts = (Object.keys(emptyCounts()) as Array<keyof ChunkMoverCounts>)
        .map((k) => `${k}=${s[k] ?? 0}`)
        .join(" ");
      console.log(`[chunk-mover] ${s.mode} ${s.stoppedReason ?? "ended"}: ${counts} errors=${s.errors}`);
      return;
    }
    const delay =
      s.consecutiveErrors > 0
        ? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (s.consecutiveErrors - 1))
        : REARM_MS;
    await this.state.storage.setAlarm(Date.now() + delay);
  }
}

/** Where a run is, for logs: a rowid, or for orphans the last key listed. */
function position(s: ChunkMoverState): string {
  if (s.mode === "orphans") return s.listAfter === null ? "the start of the bucket" : `key ${s.listAfter}`;
  return `rowid ${s.cur}`;
}
