import { chunkMoverName, databaseBindings } from "../services/shards.js";
import type { Env } from "../types.js";

/**
 * The nightly chunk clear (engram#384, engram#820): ask each database's
 * walker to empty the D1 copy of the chunks saved since its last clear.
 * Each database has its own walker and rowids (engram#394), and one that
 * cannot start does not hold back the others. The walker decides whether
 * it is safe to start and says why when it is not; the run goes on in its
 * own alarms after this returns.
 *
 * Returns how many started; throws, after asking every database, when any
 * of them failed to answer.
 */
export async function startNightlyChunkClears(env: Env): Promise<number> {
  let started = 0;
  const failed: string[] = [];
  for (const binding of databaseBindings(env)) {
    try {
      const mover = env.CHUNK_MOVER.get(env.CHUNK_MOVER.idFromName(chunkMoverName(binding)));
      const res = await mover.fetch(`https://do/daily?db=${encodeURIComponent(binding)}`, { method: "POST" });
      const body = (await res.json()) as { started?: boolean; reason?: string; error?: string; cur?: number; upto?: number };
      if (!res.ok) throw new Error(body.error ?? `chunk mover answered ${res.status}`);
      if (!body.started) {
        console.log(`[cron] chunk clear of ${binding} not started: ${body.reason}`);
        continue;
      }
      console.log(`[cron] chunk clear of ${binding} started from rowid ${body.cur} up to ${body.upto}`);
      started++;
    } catch (err) {
      console.error(`[cron] chunk clear of ${binding} failed: ${err instanceof Error ? err.message : String(err)}`);
      failed.push(binding);
    }
  }
  if (failed.length > 0) throw new Error(`chunk clear failed for ${failed.join(", ")}`);
  return started;
}
