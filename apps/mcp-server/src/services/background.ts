/**
 * Work that has to outlive the response (engram#895).
 *
 * Once a Worker has sent its response, the runtime may stop any promise it
 * was not told about. A promise that is neither awaited nor handed to
 * `ctx.waitUntil` is therefore usually lost: services/audit.ts records the
 * same pattern silently dropping nearly every audit row, and it is how
 * webhook deliveries came to be started and never made.
 *
 * A `Defer` hands such work to `waitUntil`. Failures are logged, never
 * thrown: the response has gone, so nobody is left to catch them.
 */
export type Defer = (work: Promise<unknown>) => void;

/** A Defer on the given context, or, when there is none (unit tests), one that lets the work run unwatched. */
export function deferWith(ctx: Pick<ExecutionContext, "waitUntil"> | undefined): Defer {
  return (work) => {
    const settled = work.catch((err) => {
      console.error(`[background] ${err instanceof Error ? err.message : String(err)}`);
    });
    ctx?.waitUntil(settled);
  };
}

/**
 * A Defer for a Hono request. Hono's `executionCtx` throws when the app was
 * called without one, as unit tests that use `app.request` do.
 */
export function deferFor(c: { readonly executionCtx: ExecutionContext }): Defer {
  let ctx: ExecutionContext | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  return deferWith(ctx);
}
