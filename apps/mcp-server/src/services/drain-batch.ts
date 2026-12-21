import { databaseNamed, residenceIn } from "./shards.js";
import { messageExistsAnywhere } from "./content-integrity.js";
import { withPageWriters } from "./move-writers.js";
import { deleteContent } from "./content-store.js";
import { mapConcurrent } from "../utils/map-concurrent.js";
import type { Env } from "../types.js";

/**
 * One drain batch: move up to `batch` legacy inline message contents from D1
 * into R2, starting after rowid `after`. Only replace a row after writing
 * its body or confirming an earlier attempt wrote the same body. Shared by
 * the admin backfill endpoint and the DrainerDO alarm loop.
 *
 * `binding` names the database to walk, the main one by default. Rows of an
 * organization whose data is in another database are stepped over
 * (engram#394): content/<message id> is one object for both copies, and the
 * organization may have edited or deleted the message since it moved.
 */
export interface DrainBatchResult {
  processed: number;
  /** Rows of an organization whose data is in another database, left as they are. */
  elsewhere: number;
  swapped: number;
  putFailed: number;
  nextAfter: number;
  done: boolean;
}

interface InlineMessage {
  rid: number;
  id: string;
  organization_id: string;
  content: string;
  content_encoding: string | null;
}

export async function drainBatch(
  env: Env,
  after: number,
  batch: number,
  binding = "DB",
): Promise<DrainBatchResult> {
  const db = databaseNamed(env, binding);
  if (!db) throw new Error(`unknown or unbound database: ${binding}`);
  const rows = await db.prepare(
    `SELECT rowid AS rid, id, organization_id, content, content_encoding FROM messages
     WHERE rowid > ? AND content != ''
       AND (content_encoding IS NULL OR content_encoding NOT LIKE 'r2:%')
     ORDER BY rowid LIMIT ?`,
  )
    .bind(after, batch)
    .all<InlineMessage>();

  const list = rows.results ?? [];
  if (list.length === 0) {
    return { processed: 0, elsewhere: 0, swapped: 0, putFailed: 0, nextAfter: after, done: true };
  }
  const residence = await residenceIn(env, binding);
  const here = list.filter((r) => residence(r.organization_id) === "here");
  const { swapped, putFailed } = await withPageWriters(env, binding, here, () => copyAndSwap(env, db, here));
  return {
    processed: list.length,
    elsewhere: list.length - here.length,
    swapped,
    putFailed,
    nextAfter: list[list.length - 1].rid,
    done: false,
  };
}

async function copyAndSwap(env: Env, db: D1Database, here: InlineMessage[]) {
  // An edit writes the same key before it updates D1. A stale drain must
  // never overwrite that object, even if the row still looks unchanged.
  const outcomes = await mapConcurrent(here, 25, async (r) => {
    try {
      const key = `content/${r.id}`;
      const written = await env.CONTENT.put(key, r.content, { onlyIf: { etagDoesNotMatch: "*" } });
      if (!written && (await (await env.CONTENT.get(key))?.text()) !== r.content) return null;
      return r;
    } catch {
      return null;
    }
  });
  const toSwap = outcomes.filter((r) => r !== null);
  let swapped = 0;
  if (toSwap.length > 0) {
    const results = await db.batch(
      toSwap.map((r) =>
        db.prepare(
          `UPDATE messages SET content = '', content_encoding = ?
           WHERE id = ? AND organization_id = ? AND content = ? AND content_encoding IS ?`,
        ).bind(`r2:${r.content_encoding ?? "raw"}`, r.id, r.organization_id, r.content, r.content_encoding),
      ),
    );
    for (const [i, r] of toSwap.entries()) {
      if (results[i].meta.changes > 0) swapped++;
      // A concurrent delete might have swept this key before the put. Ids
      // are never reused. A changed or moved row keeps its object.
      else if (!(await messageExistsAnywhere(env, r.id))) await deleteContent(env, [r.id]);
    }
  }

  return { swapped, putFailed: outcomes.length - toSwap.length };
}
