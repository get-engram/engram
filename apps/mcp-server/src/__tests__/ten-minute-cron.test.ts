import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import app from "../index.js";
import { reconcileStripeToD1 } from "../cron/reconcile-stripe.js";
import { watchDatabaseSizes } from "../services/storage-watch.js";
import { createMockD1 } from "./helpers.js";
import type { Env } from "../types.js";

vi.mock("../cron/reconcile-stripe.js", () => ({ reconcileStripeToD1: vi.fn() }));
vi.mock("../services/storage-watch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/storage-watch.js")>()),
  watchDatabaseSizes: vi.fn(),
}));

/**
 * The ten-minute cron times a query on D1, watches the size of each
 * database (engram#862), then repairs plans from Stripe. These are
 * separate jobs: one that fails must not stop the next, and the cron must
 * not go on into the 03:00 jobs.
 */
describe("the ten-minute cron", () => {
  const lines: string[] = [];

  beforeEach(() => {
    lines.length = 0;
    const keep = (m: string) => void lines.push(String(m));
    vi.spyOn(console, "log").mockImplementation(keep);
    vi.spyOn(console, "error").mockImplementation(keep);
    vi.mocked(watchDatabaseSizes).mockReset().mockResolvedValue(undefined);
    vi.mocked(reconcileStripeToD1).mockReset().mockResolvedValue({ checked: 0, changed: 0, errors: 0, unlinked: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function tick(db: D1Database = createMockD1()) {
    const env = { DB: db } as unknown as Env;
    await app.scheduled(
      { cron: "*/10 * * * *", scheduledTime: Date.now(), type: "scheduled", noRetry() {} } as unknown as ScheduledEvent,
      env,
      { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext,
    );
    return env;
  }

  it("runs each job once and nothing else", async () => {
    await tick();
    expect(watchDatabaseSizes).toHaveBeenCalledTimes(1);
    expect(reconcileStripeToD1).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it("repairs plans after a size watch that failed", async () => {
    vi.mocked(watchDatabaseSizes).mockRejectedValue(new Error("broken (test)"));
    await tick();
    expect(reconcileStripeToD1).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(["[storage] watch FAILED: broken (test)"]);
  });

  it("watches the sizes when the timed query failed, through the handle that tries again", async () => {
    const down = {
      prepare: () => {
        throw new Error("D1_ERROR: down (test)");
      },
    } as unknown as D1Database;
    const env = await tick(down);
    expect(lines).toEqual(["[d1-latency] probe FAILED: D1_ERROR: down (test)"]);
    expect(watchDatabaseSizes).toHaveBeenCalledTimes(1);
    // resilient() wraps the handle; the timed query alone uses the raw one.
    expect(vi.mocked(watchDatabaseSizes).mock.calls[0][0].DB).not.toBe(env.DB);
  });
});
