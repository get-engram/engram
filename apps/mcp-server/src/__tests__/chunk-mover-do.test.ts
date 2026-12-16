import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock(import("../services/chunk-mover.js"), async (importOriginal) => {
  const mod = await importOriginal();
  return { ...mod, runChunkMoverBatch: vi.fn(), runChunkClearBatch: vi.fn(), runOrphanSweepBatch: vi.fn() };
});

import { ChunkMoverDO, parseStart, type ChunkMoverState, type NightlyClear } from "../services/chunk-mover-do.js";
import {
  ChunkRestoreError,
  emptyCounts,
  runChunkClearBatch,
  runChunkMoverBatch,
  runOrphanSweepBatch,
  type ChunkMoverBatch,
  type ChunkMoverCounts,
  type OrphanSweepBatch,
} from "../services/chunk-mover.js";
import { storageReport } from "../services/storage-watch.js";
import type { Env } from "../types.js";

/**
 * engram#384: the Durable Object that drives the chunk copy/verify job, the
 * clear (stage 2) and the orphan sweep (engram#557). The page logic is
 * tested against real SQLite and R2 in chunk-text-r2.d1.test.ts,
 * chunk-clear.d1.test.ts and chunk-orphan-sweep.d1.test.ts; this covers the
 * driver — validation, the cursor, counts, pacing, back-off, the delete and
 * clear caps, the clear's ceiling and its stops, and that a stop or a
 * forced restart arriving while a page is in flight is never overwritten by
 * that page.
 */

const batch = vi.mocked(runChunkMoverBatch);
const clear = vi.mocked(runChunkClearBatch);
const sweep = vi.mocked(runOrphanSweepBatch);

/** In-memory DurableObjectState: storage round-trips through structuredClone like the real one. */
function fakeState() {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    async get(k: string) {
      return store.has(k) ? structuredClone(store.get(k)) : undefined;
    },
    async put(k: string, v: unknown) {
      store.set(k, structuredClone(v));
    },
    async setAlarm(t: number) {
      alarm = t;
    },
    async deleteAlarm() {
      alarm = null;
    },
    async getAlarm() {
      return alarm;
    },
  };
  return {
    state: { storage } as unknown as DurableObjectState,
    saved: () => store.get("s") as ChunkMoverState | undefined,
    alarmAt: () => alarm,
    /** The platform clears an alarm as it fires it. */
    clearFired: () => {
      alarm = null;
    },
  };
}

function page(over: Partial<ChunkMoverBatch> = {}): ChunkMoverBatch {
  return { ...emptyCounts(), nextAfter: 0, done: false, problems: [], ...over };
}

function sweepPage(over: Partial<OrphanSweepBatch> = {}): OrphanSweepBatch {
  return { ...emptyCounts(), nextAfterKey: null, done: false, capped: false, problems: [], ...over };
}

describe("ChunkMoverDO (engram#384)", () => {
  let fs: ReturnType<typeof fakeState>;
  let mover: ChunkMoverDO;
  /** The batches are mocked; the main database only has to exist. */
  const env = { DB: {} } as unknown as Env;

  const call = async (path: string, init?: RequestInit) => {
    const res = await mover.fetch(new Request(`https://do${path}`, init));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const start = (body: unknown) =>
    call("/start", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  const fire = async () => {
    fs.clearFired();
    await mover.alarm();
  };

  beforeEach(() => {
    fs = fakeState();
    mover = new ChunkMoverDO(fs.state, env);
    batch.mockReset();
    clear.mockReset();
    sweep.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parseStart accepts a well-formed request and names what is wrong with a bad one", () => {
    expect(parseStart({ mode: "verify", org: "org_A-1", start: 10, repair: true })).toEqual({
      mode: "verify",
      org: "org_A-1",
      start: 10,
      repair: true,
      deleteOrphans: false,
      maxDeletes: 0,
      maxClears: 0,
      force: false,
    });
    expect(parseStart({ mode: "copy" })).toEqual({
      mode: "copy",
      org: null,
      start: 0,
      repair: false,
      deleteOrphans: false,
      maxDeletes: 0,
      maxClears: 0,
      force: false,
    });
    expect(parseStart({ mode: "copy", force: true })).toMatchObject({ force: true });

    expect(parseStart({})).toMatch(/mode/);
    expect(parseStart({ mode: "move" })).toMatch(/mode/);
    expect(parseStart({ mode: "copy", repair: true })).toMatch(/verify only/);
    expect(parseStart({ mode: "verify", repair: "yes" })).toMatch(/repair/);
    expect(parseStart({ mode: "copy", org: "a/b" })).toMatch(/org/);
    expect(parseStart({ mode: "copy", org: "x".repeat(65) })).toMatch(/org/);
    expect(parseStart({ mode: "copy", org: 7 })).toMatch(/org/);
    expect(parseStart({ mode: "copy", start: -1 })).toMatch(/start/);
    expect(parseStart({ mode: "copy", start: 1.5 })).toMatch(/start/);
    expect(parseStart({ mode: "copy", start: "5" })).toMatch(/start/);
    expect(parseStart({ mode: "copy", start: Number.MAX_SAFE_INTEGER + 1 })).toMatch(/start/);
    expect(parseStart({ mode: "copy", delete: true })).toMatch(/orphans only/);
    expect(parseStart({ mode: "verify", maxDeletes: 5 })).toMatch(/orphans only/);
  });

  it("parseStart: an orphans run reports unless told to delete, and deleting needs an explicit cap", () => {
    const report = {
      mode: "orphans",
      org: null,
      start: 0,
      repair: false,
      deleteOrphans: false,
      maxDeletes: 0,
      maxClears: 0,
      force: false,
    };
    expect(parseStart({ mode: "orphans" })).toEqual(report);
    expect(parseStart({ mode: "orphans", delete: false })).toEqual(report);
    expect(parseStart({ mode: "orphans", delete: true, maxDeletes: 12, force: true })).toEqual({
      ...report,
      deleteOrphans: true,
      maxDeletes: 12,
      force: true,
    });
    expect(parseStart({ mode: "orphans", delete: true, maxDeletes: 100_000 })).toMatchObject({ maxDeletes: 100_000 });

    expect(parseStart({ mode: "orphans", delete: true })).toMatch(/maxDeletes/);
    for (const bad of [0, -1, 1.5, "5", null, 100_001]) {
      expect(parseStart({ mode: "orphans", delete: true, maxDeletes: bad })).toMatch(/maxDeletes/);
    }
    expect(parseStart({ mode: "orphans", delete: "yes", maxDeletes: 5 })).toMatch(/delete must be a boolean/);
    expect(parseStart({ mode: "orphans", maxDeletes: 5 })).toMatch(/only with delete/);
    // The sweep lists the whole bucket: these would be silently meaningless.
    expect(parseStart({ mode: "orphans", org: "org_1" })).toMatch(/whole bucket/);
    expect(parseStart({ mode: "orphans", start: 5 })).toMatch(/whole bucket/);
    expect(parseStart({ mode: "orphans", repair: true })).toMatch(/whole bucket/);
  });

  it("parseStart: a clear must name maxClears, the most rows it may clear, and no other mode takes it", () => {
    expect(parseStart({ mode: "clear", maxClears: 25 })).toEqual({
      mode: "clear",
      org: null,
      start: 0,
      repair: false,
      deleteOrphans: false,
      maxDeletes: 0,
      maxClears: 25,
      force: false,
    });
    expect(parseStart({ mode: "clear", maxClears: 10_000_000, org: "org_1", start: 812_751, force: true })).toEqual({
      mode: "clear",
      org: "org_1",
      start: 812_751,
      repair: false,
      deleteOrphans: false,
      maxDeletes: 0,
      maxClears: 10_000_000,
      force: true,
    });

    expect(parseStart({ mode: "clear" })).toMatch(/clear needs maxClears/);
    for (const bad of [0, -1, 1.5, "5", null, true, 10_000_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseStart({ mode: "clear", maxClears: bad })).toMatch(/clear needs maxClears/);
    }
    for (const mode of ["copy", "verify", "orphans"]) {
      expect(parseStart({ mode, maxClears: 5 })).toMatch(/maxClears applies to clear only/);
    }
    expect(parseStart({ mode: "clear", maxClears: 5, repair: true })).toMatch(/verify only/);
    expect(parseStart({ mode: "clear", maxClears: 5, delete: true })).toMatch(/orphans only/);
    expect(parseStart({ mode: "clear", maxClears: 5, org: "a/b" })).toMatch(/org/);
    expect(parseStart({ mode: "clear", maxClears: 5, start: -1 })).toMatch(/start/);
  });

  it("before any run: status says never started, stop is a no-op, unknown paths 404", async () => {
    expect((await call("/status")).body).toEqual({
      active: false,
      never_started: true,
      db: "DB",
      alarmSet: false,
      dailyFrom: null,
      nightly: null,
    });
    expect((await call("/stop", { method: "POST" })).body).toEqual({ stopped: false, reason: "never started" });
    expect((await call("/nope")).status).toBe(404);
  });

  it("rejects a body that is not JSON or not valid, and starts nothing", async () => {
    expect(await start("{not json")).toMatchObject({ status: 400, body: { error: "body must be JSON" } });
    expect(await start({ mode: "copy", repair: true })).toMatchObject({ status: 400 });
    expect(fs.saved()).toBeUndefined();
    expect(fs.alarmAt()).toBeNull();
  });

  it("walks pages from the cursor, sums the counts, keeps problem ids, and finishes", async () => {
    const t0 = Date.now();
    const started = await start({ mode: "copy", org: "org_1" });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ started: true, active: true, mode: "copy", org: "org_1", cur: 0 });
    expect(fs.alarmAt()).toBeGreaterThanOrEqual(t0);

    batch
      .mockResolvedValueOnce(page({ scanned: 100, copied: 100, nextAfter: 140 }))
      .mockResolvedValueOnce(
        page({ scanned: 30, copied: 29, putFailed: 1, problems: ["chk_x"], nextAfter: 190, done: true }),
      );
    await fire();

    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[0][1]).toEqual({ mode: "copy", org: "org_1", after: 0, repair: false });
    expect(batch.mock.calls[1][1]).toMatchObject({ after: 140 });

    const s = fs.saved()!;
    expect(s).toMatchObject({
      active: false,
      stoppedReason: "finished",
      cur: 190,
      batches: 2,
      scanned: 130,
      copied: 129,
      putFailed: 1,
      samples: ["chk_x"],
      errors: 0,
    });
    expect(s.finishedAt).not.toBeNull();
    expect(fs.alarmAt()).toBeNull(); // finished: not re-armed
    expect((await call("/status")).body).toMatchObject({ active: false, stoppedReason: "finished", alarmSet: false });
  });

  it("runs at most four pages per alarm, then re-arms after a pause", async () => {
    await start({ mode: "verify" });
    batch.mockImplementation(async (_env, o) => page({ scanned: 100, ok: 100, nextAfter: o.after + 100 }));
    const t0 = Date.now();
    await fire();
    expect(batch).toHaveBeenCalledTimes(4);
    expect(fs.saved()).toMatchObject({ active: true, cur: 400, batches: 4, ok: 400 });
    const delay = fs.alarmAt()! - t0;
    expect(delay).toBeGreaterThanOrEqual(750);
    expect(delay).toBeLessThan(5_000);

    await fire();
    expect(batch.mock.calls[4][1]).toMatchObject({ after: 400 });
  });

  it("keeps only the first twenty problem ids", async () => {
    await start({ mode: "verify" });
    const ids = Array.from({ length: 30 }, (_, i) => `chk_${i}`);
    batch.mockResolvedValueOnce(page({ scanned: 30, missing: 30, problems: ids, nextAfter: 30, done: true }));
    await fire();
    expect(fs.saved()!.samples).toEqual(ids.slice(0, 20));
    expect(fs.saved()!.missing).toBe(30);
  });

  it("refuses a second start while one is active, unless forced", async () => {
    const first = await start({ mode: "copy" });
    const again = await start({ mode: "verify" });
    expect(again.status).toBe(409);
    expect(fs.saved()!.runId).toBe(first.body.runId);

    const forced = await start({ mode: "verify", start: 500, force: true });
    expect(forced.status).toBe(200);
    expect(fs.saved()).toMatchObject({ mode: "verify", cur: 500, active: true });
    expect(fs.saved()!.runId).not.toBe(first.body.runId);
  });

  it("a stop that lands while a page is in flight is not overwritten by that page", async () => {
    await start({ mode: "copy" });
    batch.mockImplementationOnce(async () => {
      await call("/stop", { method: "POST" });
      return page({ scanned: 100, copied: 100, nextAfter: 100 });
    });
    await fire();

    expect(batch).toHaveBeenCalledTimes(1);
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "stopped by admin", cur: 0, copied: 0 });
    expect(fs.alarmAt()).toBeNull();
  });

  it("a forced restart that lands while a page is in flight keeps the new run's state", async () => {
    await start({ mode: "copy" });
    let newRunId: unknown;
    batch.mockImplementationOnce(async () => {
      newRunId = (await start({ mode: "verify", start: 7, force: true })).body.runId;
      return page({ scanned: 100, copied: 100, nextAfter: 100 });
    });
    await fire();

    expect(fs.saved()).toMatchObject({ runId: newRunId, mode: "verify", cur: 7, copied: 0, active: true });
    expect(fs.alarmAt()).not.toBeNull(); // the new run's alarm, untouched
  });

  it("retries a failed page from the same cursor after a back-off, then carries on", async () => {
    await start({ mode: "copy" });
    batch.mockResolvedValueOnce(page({ scanned: 100, copied: 100, nextAfter: 100 }));
    batch.mockRejectedValueOnce(new Error("D1_ERROR: overloaded (test)"));
    const t0 = Date.now();
    await fire();

    expect(fs.saved()).toMatchObject({ active: true, cur: 100, errors: 1, consecutiveErrors: 1 });
    expect(fs.saved()!.lastError).toContain("overloaded");
    const delay = fs.alarmAt()! - t0;
    expect(delay).toBeGreaterThanOrEqual(1000);
    expect(delay).toBeLessThan(5_000);

    batch.mockResolvedValueOnce(page({ scanned: 5, copied: 5, nextAfter: 105, done: true }));
    await fire();
    expect(batch.mock.calls[2][1]).toMatchObject({ after: 100 }); // same page again
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", cur: 105, consecutiveErrors: 0, errors: 1 });
  });

  it("backs off exponentially to a ceiling and stops after fifty failures in a row", async () => {
    await start({ mode: "copy" });
    batch.mockRejectedValue(new Error("down (test)"));
    const delays: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t0 = Date.now();
      await fire();
      if (fs.alarmAt() !== null) delays.push(fs.alarmAt()! - t0);
    }
    expect(delays.slice(0, 4).map((d) => Math.round(d / 1000))).toEqual([1, 2, 4, 8]);
    expect(Math.max(...delays)).toBeLessThan(61_000);
    expect(delays.length).toBe(49); // the fiftieth failure stops the run instead
    expect(fs.saved()).toMatchObject({
      active: false,
      errors: 50,
      stoppedReason: "stopped after 50 consecutive errors",
    });
    expect(fs.alarmAt()).toBeNull();
  });

  it("resumes from durable state after a restart", async () => {
    await start({ mode: "verify", org: "org_2" });
    batch.mockImplementation(async (_env, o) => page({ scanned: 100, ok: 100, nextAfter: o.after + 100 }));
    await fire();
    expect(fs.saved()).toMatchObject({ cur: 400 });

    const revived = new ChunkMoverDO(fs.state, env);
    fs.clearFired();
    await revived.alarm();
    expect(batch.mock.calls[4][1]).toEqual({ mode: "verify", org: "org_2", after: 400, repair: false });
    expect(fs.saved()).toMatchObject({ cur: 800, ok: 800 });
  });

  it("an alarm with no active run does nothing", async () => {
    await mover.alarm();
    await start({ mode: "copy" });
    await call("/stop", { method: "POST" });
    await fire();
    expect(batch).not.toHaveBeenCalled();
  });

  // ── Orphan sweep (engram#557) ─────────────────────────────────────────────

  it("orphans: pages by key, spends one delete budget across pages, and finishes", async () => {
    const started = await start({ mode: "orphans", delete: true, maxDeletes: 5 });
    expect(started.body).toMatchObject({ mode: "orphans", deleteOrphans: true, maxDeletes: 5, listAfter: null, active: true });

    sweep
      .mockResolvedValueOnce(
        sweepPage({ scanned: 1000, live: 997, orphans: 3, orphansRemoved: 3, problems: ["c1/chk_a", "c1/chk_b", "c2/chk_c"], nextAfterKey: "c2/chk_z" }),
      )
      .mockResolvedValueOnce(
        sweepPage({ scanned: 400, live: 397, young: 1, unrecognized: 1, orphans: 1, orphansRemoved: 1, problems: ["odd", "c9/chk_q"], nextAfterKey: "c9/chk_z", done: true }),
      );
    await fire();

    expect(batch).not.toHaveBeenCalled();
    expect(sweep.mock.calls[0][1]).toEqual({ after: null, deleteOrphans: true, deleteBudget: 5 });
    expect(sweep.mock.calls[1][1]).toEqual({ after: "c2/chk_z", deleteOrphans: true, deleteBudget: 2 });
    expect(fs.saved()).toMatchObject({
      active: false,
      stoppedReason: "finished",
      listAfter: "c9/chk_z",
      batches: 2,
      scanned: 1400,
      live: 1394,
      young: 1,
      unrecognized: 1,
      orphans: 4,
      orphansRemoved: 4,
      samples: ["c1/chk_a", "c1/chk_b", "c2/chk_c", "odd", "c9/chk_q"],
    });
    expect(fs.alarmAt()).toBeNull();
  });

  it("orphans report only: asks the sweep to delete nothing", async () => {
    await start({ mode: "orphans" });
    sweep.mockResolvedValueOnce(sweepPage({ scanned: 10, live: 8, orphans: 2, problems: ["a/chk_1", "a/chk_2"], nextAfterKey: "z", done: true }));
    await fire();
    expect(sweep.mock.calls[0][1]).toEqual({ after: null, deleteOrphans: false, deleteBudget: 0 });
    expect(fs.saved()).toMatchObject({ orphans: 2, orphansRemoved: 0, stoppedReason: "finished" });
  });

  it("orphans: a page over the delete cap stops the run where it stood", async () => {
    await start({ mode: "orphans", delete: true, maxDeletes: 3 });
    sweep
      .mockResolvedValueOnce(sweepPage({ scanned: 1000, orphans: 2, orphansRemoved: 2, nextAfterKey: "a/chk_9" }))
      .mockResolvedValueOnce(sweepPage({ scanned: 1000, orphans: 4, capped: true, nextAfterKey: "a/chk_9" }));
    await fire();

    expect(sweep).toHaveBeenCalledTimes(2);
    expect(sweep.mock.calls[1][1]).toMatchObject({ after: "a/chk_9", deleteBudget: 1 });
    const s = fs.saved()!;
    expect(s).toMatchObject({ active: false, listAfter: "a/chk_9", orphans: 6, orphansRemoved: 2 });
    expect(s.stoppedReason).toMatch(/^delete cap: the page after key a\/chk_9 has 4 orphans and 1 of maxDeletes 3 are left; nothing on that page was deleted$/);
    expect(s.finishedAt).not.toBeNull();
    expect(fs.alarmAt()).toBeNull();
  });

  it("orphans: a stop that lands mid-page wins, and what that page removed is logged rather than lost", async () => {
    await start({ mode: "orphans", delete: true, maxDeletes: 10 });
    sweep.mockImplementationOnce(async () => {
      await call("/stop", { method: "POST" });
      return sweepPage({ scanned: 1000, orphans: 2, orphansRemoved: 2, nextAfterKey: "k/chk_2" });
    });
    await fire();

    expect(sweep).toHaveBeenCalledTimes(1);
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "stopped by admin", listAfter: null, orphansRemoved: 0 });
    expect(fs.alarmAt()).toBeNull();
    const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toMatch(/that page removed 2 orphaned objects, which are not in the run's counts/);
  });

  it("orphans: a failed page is retried from the same key", async () => {
    await start({ mode: "orphans" });
    sweep.mockResolvedValueOnce(sweepPage({ scanned: 1000, live: 1000, nextAfterKey: "m/chk_5" }));
    sweep.mockRejectedValueOnce(new Error("list failed (test)"));
    await fire();
    expect(fs.saved()).toMatchObject({ active: true, listAfter: "m/chk_5", errors: 1, consecutiveErrors: 1 });
    expect(vi.mocked(console.error).mock.calls[0][0]).toContain("page after key m/chk_5 failed");

    sweep.mockResolvedValueOnce(sweepPage({ scanned: 3, live: 3, nextAfterKey: "z/chk_1", done: true }));
    await fire();
    expect(sweep.mock.calls[2][1]).toMatchObject({ after: "m/chk_5" });
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", listAfter: "z/chk_1", live: 1003 });
  });

  // ── Clear (engram#384 stage 2) ───────────────────────────────────────────

  /** A mover whose database answers the highest-rowid read with `top`, or fails it; `seen` gets each SQL. */
  function clearMover(top: number | Error, seen: string[] = []): ChunkMoverDO {
    const db = {
      prepare: (sql: string) => ({
        first: async () => {
          seen.push(sql);
          if (top instanceof Error) throw top;
          return { top };
        },
      }),
    };
    return new ChunkMoverDO(fs.state, { DB: db } as unknown as Env);
  }

  it("clear: start records the highest rowid as the run's ceiling; no other mode reads it", async () => {
    const seen: string[] = [];
    mover = clearMover(9_000, seen);
    const started = await start({ mode: "clear", maxClears: 120, org: "org_1" });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ mode: "clear", org: "org_1", cur: 0, upto: 9_000, maxClears: 120, cleared: 0, active: true });
    expect(fs.saved()).toMatchObject({ upto: 9_000, maxClears: 120 });
    expect(seen).toEqual(["SELECT MAX(rowid) AS top FROM conversation_chunks"]);

    const copy = await start({ mode: "copy", force: true });
    expect(copy.body).toMatchObject({ mode: "copy", upto: null, maxClears: 0 });
    expect(seen).toHaveLength(1);
  });

  it("clear: a start that cannot read the ceiling starts nothing", async () => {
    mover = clearMover(new Error("D1_ERROR: no such table (test)"));
    const refused = await start({ mode: "clear", maxClears: 5 });
    expect(refused).toMatchObject({
      status: 503,
      body: { error: "could not read the highest rowid: D1_ERROR: no such table (test)" },
    });
    expect(fs.saved()).toBeUndefined();
    expect(fs.alarmAt()).toBeNull();
  });

  it("clear: pages under the ceiling, never asks for more rows than the cap has left, and stops at the cap with where to resume", async () => {
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 120, org: "org_1" });
    clear
      .mockResolvedValueOnce(page({ scanned: 50, cleared: 48, young: 1, skipped: 1, nextAfter: 300 }))
      .mockResolvedValueOnce(page({ scanned: 50, cleared: 50, nextAfter: 420 }))
      .mockResolvedValueOnce(page({ scanned: 22, cleared: 22, nextAfter: 450 }));
    await fire();

    expect(batch).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
    expect(clear.mock.calls.map((c) => c[1])).toEqual([
      { after: 0, upto: 9_000, org: "org_1", limit: 50 },
      { after: 300, upto: 9_000, org: "org_1", limit: 50 },
      { after: 420, upto: 9_000, org: "org_1", limit: 22 },
    ]);
    const s = fs.saved()!;
    expect(s).toMatchObject({ active: false, cur: 450, cleared: 120, young: 1, skipped: 1, scanned: 122, batches: 3 });
    expect(s.stoppedReason).toBe("clear cap: cleared 120 rows, the maxClears of this run; resume with start 450");
    expect(s.finishedAt).not.toBeNull();
    expect(fs.alarmAt()).toBeNull();

    // Resuming where it stopped, under a new ceiling, with a new cap.
    mover = clearMover(9_200);
    await start({ mode: "clear", maxClears: 1_000, org: "org_1", start: 450 });
    clear.mockResolvedValueOnce(page({ scanned: 40, cleared: 40, nextAfter: 9_200, done: true }));
    await fire();
    expect(clear.mock.calls[3][1]).toEqual({ after: 450, upto: 9_200, org: "org_1", limit: 50 });
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", cleared: 40, cur: 9_200 });
  });

  it("clear: a page that finds a cleared row with no object three times over stops the run, its id in samples", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 1_000 });
    const lost = page({ scanned: 50, clearedOk: 49, lost: 1, problems: ["chk_gone"], nextAfter: 180 });
    clear.mockResolvedValueOnce(page({ scanned: 50, cleared: 50, nextAfter: 100 }));
    for (let look = 1; look <= 2; look++) {
      clear.mockResolvedValueOnce(lost);
      const before = Date.now();
      await fire();
      // Not stopped yet: the same page again, a minute later.
      expect(clear).toHaveBeenCalledTimes(1 + look);
      expect(fs.saved()).toMatchObject({ active: true, cur: 100, cleared: 50, lost: 0, stoppedReason: null, samples: [] });
      expect(fs.alarmAt()! - before).toBeGreaterThanOrEqual(60_000);
      expect(fs.alarmAt()! - before).toBeLessThan(65_000);
    }
    // A restart between two looks does not start the count over.
    mover = clearMover(9_000);
    clear.mockResolvedValueOnce(lost);
    await fire();

    expect(clear.mock.calls.slice(1).map((c) => c[1].after)).toEqual([100, 100, 100]);
    const s = fs.saved()!;
    expect(s).toMatchObject({ active: false, cur: 180, scanned: 100, cleared: 50, clearedOk: 49, lost: 1, samples: ["chk_gone"] });
    expect(s.stoppedReason).toBe(
      "lost: the page after rowid 100 found 1 cleared rows with no object 3 times, a minute apart " +
        "(their ids are in samples); clearing stopped",
    );
    expect(fs.alarmAt()).toBeNull();
    expect((await call("/daily", { method: "POST" })).body).toMatchObject({ started: false });
  });

  it("clear: a delete caught halfway is gone at the next look, and the run carries on with every count right", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 100 });
    // First look: 30 rows cleared and 2 given back, so 32 have left the page.
    clear.mockResolvedValueOnce(
      page({ scanned: 50, cleared: 30, restored: 2, clearedOk: 10, young: 7, lost: 1, firstYoung: 144, problems: ["chk_going"], nextAfter: 150 }),
    );
    await fire();
    expect(fs.saved()).toMatchObject({ active: true, cur: 0, scanned: 32, cleared: 30, restored: 2, clearedOk: 0, lost: 0, firstYoung: 144 });

    // Second look: what is left of the page, and never more than the cap allows.
    clear.mockResolvedValueOnce(page({ scanned: 17, clearedOk: 10, young: 7, firstYoung: 144, nextAfter: 150 }));
    // A later page with one of its own starts its looks from one again.
    clear.mockResolvedValueOnce(page({ scanned: 50, clearedOk: 49, lost: 1, problems: ["chk_other"], nextAfter: 200 }));
    await fire();
    expect(clear.mock.calls.map((c) => [c[1].after, c[1].limit])).toEqual([[0, 50], [0, 50], [150, 50]]);
    expect(fs.saved()).toMatchObject({ active: true, cur: 150, lostLooks: 1, scanned: 49, cleared: 30, clearedOk: 10, young: 7, samples: [] });

    clear.mockResolvedValueOnce(page({ scanned: 49, clearedOk: 49, nextAfter: 200, done: true }));
    await fire();
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", lost: 0, scanned: 98, clearedOk: 59, samples: [] });
  });

  it("clear: a stop while it waits to look again ends the run", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 100 });
    clear.mockResolvedValueOnce(page({ scanned: 1, lost: 1, problems: ["chk_going"], nextAfter: 1 }));
    await fire();
    expect((await call("/stop", { method: "POST" })).body).toMatchObject({ stopped: true, stoppedReason: "stopped by admin" });
    expect(fs.alarmAt()).toBeNull();
    await fire();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("clear: a restore that keeps failing stops the run at once, the rows' ids in samples", async () => {
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 1_000 });
    clear
      .mockResolvedValueOnce(page({ scanned: 50, cleared: 50, nextAfter: 100 }))
      .mockRejectedValueOnce(new ChunkRestoreError(["chk_a", "chk_b"], new Error("D1 down (test)")));
    await fire();

    expect(clear).toHaveBeenCalledTimes(2);
    const s = fs.saved()!;
    expect(s).toMatchObject({ active: false, cur: 100, cleared: 50, errors: 1, samples: ["chk_a", "chk_b"] });
    expect(s.stoppedReason).toBe(
      "restore failed after rowid 100: 2 cleared rows whose objects went missing or changed could not be " +
        "given their text back (their ids are in samples); clearing stopped",
    );
    expect(s.lastError).toContain("could not restore 2 cleared chunks");
    expect(fs.alarmAt()).toBeNull();
  });

  it("clear: any other failure retries the same page under the same ceiling", async () => {
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 1_000 });
    clear
      .mockResolvedValueOnce(page({ scanned: 50, cleared: 50, nextAfter: 100 }))
      .mockRejectedValueOnce(new Error("Network connection lost (test)"));
    await fire();
    expect(fs.saved()).toMatchObject({ active: true, cur: 100, cleared: 50, errors: 1, consecutiveErrors: 1 });

    clear.mockResolvedValueOnce(page({ scanned: 3, cleared: 3, nextAfter: 103, done: true }));
    await fire();
    expect(clear.mock.calls[2][1]).toEqual({ after: 100, upto: 9_000, org: null, limit: 50 });
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", cleared: 53 });
  });

  it("clear: a stop that lands mid-page wins, and what that page cleared is logged rather than lost", async () => {
    mover = clearMover(9_000);
    await start({ mode: "clear", maxClears: 1_000 });
    clear.mockImplementationOnce(async () => {
      await call("/stop", { method: "POST" });
      return page({ scanned: 50, cleared: 47, restored: 1, nextAfter: 100 });
    });
    await fire();

    expect(clear).toHaveBeenCalledTimes(1);
    expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "stopped by admin", cur: 0, cleared: 0 });
    expect(fs.alarmAt()).toBeNull();
    const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toMatch(/that page cleared 47 and restored 1 rows, which are not in the run's counts/);
  });

  it("clear: a stored run without its ceiling or cap is stopped, never walked", async () => {
    const base = {
      ...emptyCounts(),
      runId: "run-odd",
      mode: "clear",
      org: null,
      repair: false,
      cur: 0,
      listAfter: null,
      deleteOrphans: false,
      maxDeletes: 0,
      active: true,
      startedAt: "2026-11-06T21:00:00.000Z",
      finishedAt: null,
      stoppedReason: null,
      batches: 0,
      errors: 0,
      consecutiveErrors: 0,
      lastError: null,
      samples: [],
    };
    for (const odd of [{ upto: null, maxClears: 5 }, { maxClears: 5 }, { upto: 9_000 }]) {
      await fs.state.storage.put("s", { ...base, ...odd });
      mover = new ChunkMoverDO(fs.state, env);
      await fire();
      expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "clear run has no upto or maxClears; start it again" });
    }
    expect(clear).not.toHaveBeenCalled();
  });

  it("a run persisted before the orphan counts existed keeps counting after the upgrade, without NaN", async () => {
    // What a pre-#557 deploy stored for a run that is still going.
    const before = {
      scanned: 1000, copied: 1000, putFailed: 0, ok: 0, missing: 0, mismatched: 0, repaired: 0,
      raced: 0, orphansRemoved: 0, clearedOk: 0, lost: 0,
      runId: "run-before-557", mode: "copy", org: "org_1", repair: false, cur: 5000, active: true,
      startedAt: "2026-11-06T15:26:30.607Z", finishedAt: null, stoppedReason: null,
      batches: 10, errors: 0, consecutiveErrors: 0, lastError: null, samples: [],
    };
    await fs.state.storage.put("s", before);
    const upgraded = new ChunkMoverDO(fs.state, env);

    batch.mockResolvedValueOnce(page({ scanned: 100, copied: 100, nextAfter: 5100, done: true }));
    fs.clearFired();
    await upgraded.alarm();

    expect(batch.mock.calls[0][1]).toEqual({ mode: "copy", org: "org_1", after: 5000, repair: false });
    const s = fs.saved()!;
    expect(s).toMatchObject({ runId: "run-before-557", scanned: 1100, copied: 1100, cur: 5100, stoppedReason: "finished" });
    for (const k of Object.keys(emptyCounts()) as Array<keyof ChunkMoverCounts>) {
      expect(Number.isFinite(s[k]), k).toBe(true);
    }
    const summary = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join("\n");
    expect(summary).toContain("scanned=1100");
    expect(summary).not.toContain("NaN");
  });

  describe("the nightly clear (engram#820)", () => {
    const daily = () => call("/daily", { method: "POST" });
    const dailyFrom = async () => (await call("/status")).body.dailyFrom;

    /** A clear across every organization from `from` that reaches its ceiling. */
    async function finishAllOrgClear(from: number, top: number) {
      mover = clearMover(top);
      await start({ mode: "clear", maxClears: 1_000_000, start: from });
      clear.mockResolvedValueOnce(page({ scanned: 10, cleared: 10, nextAfter: top, done: true }));
      await fire();
      expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished" });
    }

    it("starts nothing before a clear across every organization has finished", async () => {
      mover = clearMover(9_000);
      expect((await daily()).body).toEqual({
        started: false,
        reason: "no clear across every organization has finished yet",
      });
      expect(await dailyFrom()).toBeNull();
      expect(fs.alarmAt()).toBeNull();
    });

    it("a clear of one organization, or one stopped at its cap, does not set where the nightly clear starts", async () => {
      mover = clearMover(9_000);
      await start({ mode: "clear", maxClears: 1_000, org: "org_1" });
      clear.mockResolvedValueOnce(page({ scanned: 5, cleared: 5, nextAfter: 9_000, done: true }));
      await fire();
      expect(await dailyFrom()).toBeNull();

      await start({ mode: "clear", maxClears: 5 });
      clear.mockResolvedValueOnce(page({ scanned: 5, cleared: 5, nextAfter: 400 }));
      await fire();
      expect(fs.saved()!.stoppedReason).toMatch(/^clear cap/);
      expect(await dailyFrom()).toBeNull();
      expect((await daily()).body.started).toBe(false);
    });

    it("after a full clear, starts a capped clear across every organization from that clear's ceiling", async () => {
      await finishAllOrgClear(1_000, 9_000);
      expect(await dailyFrom()).toBe(9_000);

      mover = clearMover(9_800);
      const started = await daily();
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({ started: true, mode: "clear", org: null, cur: 9_000, upto: 9_800, maxClears: 300_000 });
      expect(fs.alarmAt()).not.toBeNull();

      // When it reaches its own ceiling, the next night starts from there.
      clear.mockResolvedValueOnce(page({ scanned: 8, cleared: 8, nextAfter: 9_800, done: true }));
      await fire();
      expect(clear.mock.calls.at(-1)![1]).toEqual({ after: 9_000, upto: 9_800, org: null, limit: 50 });
      expect(await dailyFrom()).toBe(9_800);
    });

    it("never moves its starting point back when no row was left waiting", async () => {
      await finishAllOrgClear(1_000, 9_000);
      await finishAllOrgClear(0, 5_000);
      expect(await dailyFrom()).toBe(9_000);
    });

    it("starts the next night just below the first row it left as too new, not at its ceiling", async () => {
      await finishAllOrgClear(1_000, 9_000);

      // A night's rows are all under a day old when that night's clear
      // walks them. Starting the next night at the ceiling skipped every
      // one of them for good.
      mover = clearMover(9_800);
      await daily();
      clear
        .mockResolvedValueOnce(page({ scanned: 50, young: 50, nextAfter: 9_400, firstYoung: 9_012 }))
        .mockResolvedValueOnce(page({ scanned: 30, young: 30, nextAfter: 9_800, firstYoung: 9_401, done: true }));
      await fire();
      await fire();
      expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", young: 80, firstYoung: 9_012 });
      expect(await dailyFrom()).toBe(9_011);

      // The next night walks them again, settled now, and moves on.
      mover = clearMover(10_500);
      expect((await daily()).body).toMatchObject({ started: true, cur: 9_011, upto: 10_500, firstYoung: null });
      clear.mockResolvedValueOnce(page({ scanned: 90, cleared: 80, young: 10, nextAfter: 10_500, firstYoung: 9_950, done: true }));
      await fire();
      expect(await dailyFrom()).toBe(9_949);
    });

    it("moves its starting point back for a row found waiting below it", async () => {
      // Where the nights before the fix left it: at a ceiling, past rows
      // that were too new each time.
      await finishAllOrgClear(1_000, 9_000);

      mover = clearMover(9_600);
      await start({ mode: "clear", maxClears: 1_000_000, start: 8_000 });
      clear.mockResolvedValueOnce(page({ scanned: 60, cleared: 40, young: 20, nextAfter: 9_600, firstYoung: 8_700, done: true }));
      await fire();
      expect(await dailyFrom()).toBe(8_699);
    });

    it("a clear of one organization that leaves rows as too new does not move the starting point", async () => {
      await finishAllOrgClear(1_000, 9_000);
      mover = clearMover(9_600);
      await start({ mode: "clear", maxClears: 1_000, org: "org_1" });
      clear.mockResolvedValueOnce(page({ scanned: 5, young: 5, nextAfter: 9_600, firstYoung: 8_700, done: true }));
      await fire();
      expect(await dailyFrom()).toBe(9_000);
    });

    it("leaves a run that is going alone", async () => {
      await finishAllOrgClear(1_000, 9_000);
      await start({ mode: "verify" });
      const before = fs.saved()!.runId;
      expect((await daily()).body).toEqual({ started: false, reason: "a run is active" });
      expect(fs.saved()!.runId).toBe(before);
    });

    it("starts nothing after a clear stopped because some text might exist nowhere", async () => {
      await finishAllOrgClear(1_000, 9_000);
      mover = clearMover(9_500);
      await start({ mode: "clear", maxClears: 1_000, start: 9_000 });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      clear.mockResolvedValue(page({ scanned: 5, lost: 1, problems: ["chk_gone"], nextAfter: 9_100 }));
      for (let look = 0; look < 3; look++) await fire();
      const res = await daily();
      expect(res.body.started).toBe(false);
      expect(res.body.reason).toMatch(/^the last clear stopped: lost:/);
      expect(fs.saved()!.samples).toEqual(["chk_gone"]);
    });

    describe("what it remembers of the last one (engram#862)", () => {
      const nightly = async () => (await call("/status")).body.nightly as NightlyClear | null;
      const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

      /** A nightly clear that has started, from 9,000 up to `top`. */
      async function startedNightly(top = 9_800) {
        await finishAllOrgClear(1_000, 9_000);
        mover = clearMover(top);
        expect((await daily()).body.started).toBe(true);
      }

      /** A page with a row whose text is gone, read the three times it takes to stop on it. */
      async function stopOnLost(cleared: number) {
        for (const now of [{ cleared }, { clearedOk: cleared }, { clearedOk: cleared }]) {
          clear.mockResolvedValueOnce(page({ scanned: cleared + 1, ...now, lost: 1, problems: ["chk_gone"], nextAfter: 9_100 }));
          await fire();
        }
      }

      it("why it did not start, asked when", async () => {
        mover = clearMover(9_000);
        expect(await nightly()).toBeNull();
        const t0 = Date.now();
        await daily();
        const n = (await nightly())!;
        expect(n).toEqual({
          askedAt: expect.stringMatching(ISO),
          started: false,
          reason: "no clear across every organization has finished yet",
          cleared: 0,
          running: false,
          finishedAt: null,
          stoppedReason: null,
        });
        expect(Date.parse(n.askedAt)).toBeGreaterThanOrEqual(t0);
      });

      it("that another run was in its way, or that a clear before it had stopped", async () => {
        await finishAllOrgClear(1_000, 9_000);
        await start({ mode: "verify" });
        await daily();
        expect(await nightly()).toMatchObject({ started: false, reason: "a run is active", running: false, cleared: 0 });

        mover = clearMover(9_500);
        await start({ mode: "clear", maxClears: 1_000, start: 9_000, force: true });
        await stopOnLost(4);
        await daily();
        // The stopped clear was not the nightly job's, so its rows are not.
        expect(await nightly()).toMatchObject({
          started: false,
          reason: expect.stringMatching(/^the last clear stopped: lost:/),
          cleared: 0,
          stoppedReason: null,
        });
      });

      it("that it could not read the highest rowid", async () => {
        await finishAllOrgClear(1_000, 9_000);
        mover = clearMover(new Error("D1_ERROR: overloaded (test)"));
        const res = await daily();
        expect(res).toEqual({ status: 503, body: { error: "could not read the highest rowid: D1_ERROR: overloaded (test)" } });
        expect(await nightly()).toMatchObject({
          started: false,
          reason: "could not read the highest rowid: D1_ERROR: overloaded (test)",
          running: false,
        });
      });

      it("the run it started: going, with the rows so far, then ended", async () => {
        await startedNightly();
        expect(await nightly()).toMatchObject({ started: true, reason: null, running: true, cleared: 0, finishedAt: null, stoppedReason: null });

        clear.mockImplementation(async (_env, o) => page({ scanned: 10, cleared: 10, nextAfter: o.after + 10 }));
        await fire(); // four pages
        expect(await nightly()).toMatchObject({ running: true, cleared: 40, stoppedReason: null });

        clear.mockReset();
        clear.mockResolvedValueOnce(page({ scanned: 2, cleared: 2, nextAfter: 9_800, done: true }));
        await fire();
        expect(await nightly()).toMatchObject({
          started: true,
          running: false,
          cleared: 42,
          finishedAt: expect.stringMatching(ISO),
          stoppedReason: "finished",
        });
      });

      it("how it ended, after a later run took its place and a restart", async () => {
        await startedNightly();
        clear.mockResolvedValueOnce(page({ scanned: 9, cleared: 8, nextAfter: 9_800, done: true }));
        await fire();
        const ended = await nightly();
        expect(ended).toMatchObject({ cleared: 8, running: false, stoppedReason: "finished" });

        // Two runs by hand, each with counts of its own.
        for (let i = 0; i < 2; i++) {
          await start({ mode: "clear", maxClears: 1_000, org: "org_1" });
          clear.mockResolvedValueOnce(page({ scanned: 70, cleared: 70, nextAfter: 9_800 }));
          clear.mockRejectedValueOnce(new Error("down (test)"));
          await fire();
          expect((await call("/status")).body).toMatchObject({ active: true, cleared: 70, org: "org_1" });
          expect(await nightly()).toEqual(ended);
          await call("/stop", { method: "POST" });
          expect(await nightly()).toEqual(ended);
        }
        mover = clearMover(9_800);
        expect(await nightly()).toEqual(ended);
      });

      it("that it stopped early, stopped by hand included", async () => {
        await startedNightly();
        await stopOnLost(3);
        expect(await nightly()).toMatchObject({ started: true, running: false, cleared: 3, stoppedReason: expect.stringMatching(/^lost: /) });
        // The night after, nothing starts because of it.
        await daily();
        expect(await nightly()).toMatchObject({ started: false, reason: expect.stringMatching(/^the last clear stopped: lost: /), cleared: 0 });

        await startedNightly(9_900);
        await call("/stop", { method: "POST" });
        expect(await nightly()).toMatchObject({ started: true, running: false, stoppedReason: "stopped by admin" });
      });

      it("that a forced run cut it short", async () => {
        await startedNightly();
        clear.mockResolvedValueOnce(page({ scanned: 50, cleared: 50, nextAfter: 9_100 }));
        clear.mockRejectedValueOnce(new Error("down (test)"));
        await fire();
        await start({ mode: "verify", force: true });
        expect((await call("/status")).body).toMatchObject({ active: true, mode: "verify" });
        expect(await nightly()).toMatchObject({
          started: true,
          running: false,
          cleared: 50,
          finishedAt: expect.stringMatching(ISO),
          stoppedReason: "replaced by another run",
        });
      });

      it("the clear still going when it is asked for again, and when that was", async () => {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-10T03:00:00.000Z") });
        try {
          await startedNightly();
          clear.mockResolvedValueOnce(page({ scanned: 50, cleared: 50, nextAfter: 9_100 }));
          clear.mockRejectedValueOnce(new Error("down (test)"));
          await fire();
          const going = await nightly();
          expect(going).toMatchObject({ askedAt: "2026-03-10T03:00:00.000Z", started: true, running: true, cleared: 50 });

          // Twice in one night, and still going the night after.
          for (const at of ["2026-03-10T03:00:01.000Z", "2026-03-11T03:00:00.000Z"]) {
            vi.setSystemTime(Date.parse(at));
            expect((await daily()).body).toEqual({ started: false, reason: "a run is active" });
            expect(await nightly()).toEqual(going);
          }

          clear.mockResolvedValueOnce(page({ scanned: 3, cleared: 3, nextAfter: 9_800, done: true }));
          await fire();
          expect(await nightly()).toMatchObject({ started: true, running: false, cleared: 53, stoppedReason: "finished" });
        } finally {
          vi.useRealTimers();
        }
      });

      it("only the last night", async () => {
        await startedNightly();
        clear.mockResolvedValueOnce(page({ scanned: 8, cleared: 8, nextAfter: 9_800, done: true }));
        await fire();
        mover = clearMover(10_000);
        await daily();
        expect(await nightly()).toMatchObject({ started: true, running: true, cleared: 0, finishedAt: null, stoppedReason: null });
        clear.mockResolvedValueOnce(page({ scanned: 1, cleared: 1, nextAfter: 10_000, done: true }));
        await fire();
        expect(await nightly()).toMatchObject({ running: false, cleared: 1, stoppedReason: "finished" });
      });

      it("in the words the daily report reads", async () => {
        await startedNightly();
        clear.mockResolvedValueOnce(page({ scanned: 8, cleared: 8, nextAfter: 9_800, done: true }));
        await fire();
        const stmt = {
          bind: () => stmt,
          first: async () => null,
          all: async () => ({ results: [], meta: { size_after: 4_096 } }),
        };
        const asked: string[] = [];
        const walker = {
          fetch: (url: string, init?: RequestInit) => {
            asked.push(url);
            return mover.fetch(new Request(url, init));
          },
        };
        const [db] = await storageReport({
          DB: { prepare: () => stmt },
          CHUNK_MOVER: { idFromName: (name: string) => name, get: () => walker },
        } as unknown as Env);
        expect(asked).toEqual(["https://do/status?db=DB"]);
        expect(db.clear).toEqual({ asked_at: (await nightly())!.askedAt, cleared: 8, running: false, problem: null });
      });
    });
  });

  describe("one walker per database (engram#394)", () => {
    /** A main database and SHARD_A, each answering MAX(rowid) with its own top. */
    function shardEnv() {
      const top = (n: number) =>
        ({
          prepare: () => ({ first: async () => ({ top: n }) }),
        }) as unknown as D1Database;
      return { DB: top(9_000), SHARD_A: top(40) } as unknown as Env;
    }
    const shardCall = async (m: ChunkMoverDO, path: string, init?: RequestInit) => {
      const res = await m.fetch(new Request(`https://do${path}`, init));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    it("walks the shard it was given, from that shard's own rowids, and says which in its status", async () => {
      const e = shardEnv();
      const m = new ChunkMoverDO(fs.state, e);
      const started = await shardCall(m, "/start?db=SHARD_A", {
        method: "POST",
        body: JSON.stringify({ mode: "clear", maxClears: 100 }),
      });
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({ db: "SHARD_A", upto: 40, cur: 0 });
      clear.mockResolvedValueOnce(page({ scanned: 4, cleared: 4, nextAfter: 40, done: true }));
      fs.clearFired();
      await m.alarm();
      expect(clear).toHaveBeenCalledTimes(1);
      expect(clear.mock.calls[0][1].on).toMatchObject({ binding: "SHARD_A", db: expect.anything() });
      expect(clear.mock.calls[0][1]).toMatchObject({ after: 0, upto: 40 });
      expect((await shardCall(m, "/status?db=SHARD_A")).body).toMatchObject({ db: "SHARD_A", dailyFrom: 40 });
    });

    it("starts a shard's first nightly clear at its first row, and the next one where that run ended", async () => {
      // Nobody has to run a clear by hand first, as they do on the main
      // database: until this, a new shard kept all its text in D1.
      const m = new ChunkMoverDO(fs.state, shardEnv());
      const first = await shardCall(m, "/daily?db=SHARD_A", { method: "POST" });
      expect(first.body).toMatchObject({ started: true, mode: "clear", org: null, cur: 0, upto: 40 });
      clear.mockResolvedValueOnce(page({ scanned: 40, cleared: 40, nextAfter: 40, done: true }));
      fs.clearFired();
      await m.alarm();
      expect((await shardCall(m, "/daily?db=SHARD_A", { method: "POST" })).body).toMatchObject({ started: true, cur: 40 });
    });

    it("leaves a shard's clear stopped when an operator stopped it", async () => {
      const m = new ChunkMoverDO(fs.state, shardEnv());
      const post = (path: string, body?: unknown) =>
        shardCall(m, `${path}?db=SHARD_A`, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
      const runToTheEnd = async () => {
        clear.mockResolvedValueOnce(page({ scanned: 40, cleared: 40, nextAfter: 40, done: true }));
        fs.clearFired();
        await m.alarm();
      };
      // Whatever it was clearing: a nightly run would start over every account.
      for (const org of [undefined, "org_a"]) {
        await post("/start", { mode: "clear", maxClears: 100, org });
        await post("/stop");
        expect((await post("/daily")).body).toEqual({
          started: false,
          reason: "no clear across every organization has finished yet, and the last one was stopped by admin",
        });
        expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "stopped by admin" });
      }
      // Stopping a copy says nothing about clearing.
      await post("/start", { mode: "copy" });
      await post("/stop");
      expect((await post("/daily")).body).toMatchObject({ started: true, cur: 0 });
      await post("/stop");
      // Once one has been run to its end by hand, the nights go on from there.
      await post("/start", { mode: "clear", maxClears: 100 });
      await runToTheEnd();
      expect((await post("/daily")).body).toMatchObject({ started: true, cur: 40 });
      await post("/stop");
      expect((await post("/daily")).body).toMatchObject({ started: true, cur: 40 });
    });

    it("starts the next nightly clear below the rows a move brought in, and never later than before", async () => {
      const m = new ChunkMoverDO(fs.state, shardEnv());
      const arrived = (from: unknown) => shardCall(m, `/arrived?db=SHARD_A&from=${from}`, { method: "POST" });
      // Nothing has run yet: the first nightly clear starts at the first row as it is.
      expect((await arrived(12)).body).toEqual({ dailyFrom: null });

      await shardCall(m, "/daily?db=SHARD_A", { method: "POST" });
      clear.mockResolvedValueOnce(page({ scanned: 40, cleared: 40, nextAfter: 40, done: true }));
      fs.clearFired();
      await m.alarm();
      expect((await arrived(41)).body).toEqual({ dailyFrom: 40 });
      expect((await arrived(12)).body).toEqual({ dailyFrom: 11 });
      expect((await arrived(30)).body).toEqual({ dailyFrom: 11 });
      expect((await shardCall(m, "/daily?db=SHARD_A", { method: "POST" })).body).toMatchObject({ started: true, cur: 11 });

      for (const bad of ["", "0", "-3", "1.5", "x"]) expect((await arrived(bad)).status, bad).toBe(400);
      expect((await shardCall(m, "/arrived?db=SHARD_A", { method: "POST" })).status).toBe(400);
    });

    it("rows that arrive while a clear is going are below its next start, whatever it had passed", async () => {
      const m = new ChunkMoverDO(fs.state, shardEnv());
      await shardCall(m, "/daily?db=SHARD_A", { method: "POST" });
      clear.mockResolvedValueOnce(page({ scanned: 20, cleared: 20, nextAfter: 20, firstYoung: 18 }));
      clear.mockImplementationOnce(async () => {
        await shardCall(m, "/arrived?db=SHARD_A&from=25", { method: "POST" }); // above what it left: no change
        await shardCall(m, "/arrived?db=SHARD_A&from=5", { method: "POST" });
        await shardCall(m, "/arrived?db=SHARD_A&from=12", { method: "POST" }); // nor does a later one raise it
        return page({ scanned: 20, cleared: 20, nextAfter: 40, done: true });
      });
      fs.clearFired();
      await m.alarm();
      expect(fs.saved()).toMatchObject({ active: false, stoppedReason: "finished", firstYoung: 5 });
      expect((await shardCall(m, "/status?db=SHARD_A")).body).toMatchObject({ dailyFrom: 4 });
    });

    it("keeps its database for good: a request for another one is refused, even after a restart", async () => {
      const e = shardEnv();
      const m = new ChunkMoverDO(fs.state, e);
      await shardCall(m, "/status?db=SHARD_A");
      const other = await shardCall(m, "/start", { method: "POST", body: JSON.stringify({ mode: "copy" }) });
      expect(other.status).toBe(409);
      expect(batch).not.toHaveBeenCalled();
      const revived = new ChunkMoverDO(fs.state, e);
      expect((await shardCall(revived, "/status?db=DB")).status).toBe(409);
      expect((await shardCall(revived, "/status?db=SHARD_A")).body).toMatchObject({ db: "SHARD_A" });
    });

    it("the main database's walker, with a run already stored, never takes a shard", async () => {
      await start({ mode: "copy" });
      const res = await call("/status?db=SHARD_A");
      expect(res.status).toBe(409);
      expect((await call("/status")).body).toMatchObject({ db: "DB", active: true });
    });

    it("refuses a database the worker does not bind, and the orphan sweep anywhere but the main database", async () => {
      const e = shardEnv();
      expect((await shardCall(new ChunkMoverDO(fakeState().state, e), "/status?db=SHARD_B")).status).toBe(400);
      const m = new ChunkMoverDO(fs.state, e);
      const res = await shardCall(m, "/start?db=SHARD_A", { method: "POST", body: JSON.stringify({ mode: "orphans" }) });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/main database/);
      expect(sweep).not.toHaveBeenCalled();
    });

    it("stops a run whose database is no longer bound, rather than walk another with its cursor", async () => {
      const e = shardEnv();
      const m = new ChunkMoverDO(fs.state, e);
      await shardCall(m, "/start?db=SHARD_A", { method: "POST", body: JSON.stringify({ mode: "copy" }) });
      const unbound = new ChunkMoverDO(fs.state, { DB: (e as unknown as { DB: D1Database }).DB } as unknown as Env);
      fs.clearFired();
      await unbound.alarm();
      expect(batch).not.toHaveBeenCalled();
      expect(fs.saved()).toMatchObject({ active: false, stoppedReason: expect.stringMatching(/SHARD_A is no longer bound/) });
      expect(fs.alarmAt()).toBeNull();
    });
  });
});
