import { eraseOldCopy, withMoveCommand } from "../services/org-move.js";
import {
  getExpiredOrganizations,
  getChunkPurgeBatch,
  deleteChunkRowsAndFts,
  getMessagePurgeBatch,
  deleteMessageRowsByIds,
  getRevisionPurgeBatch,
  deleteRevisionRowsByIds,
  countOrgHeavyData,
  deleteOrganizationById,
  getAttachmentPurgeBatch,
  deleteAttachmentRowsByIds,
} from "@getengram/db";
import { deleteContent } from "../services/content-store.js";
import { attachmentKey } from "../services/attachments.js";
import { chunkObjectKey, deleteChunkObjects } from "../services/chunk-store.js";
import { deleteVectorsByIds } from "../services/vectorize.js";
import type { Env } from "../types.js";
import { databaseBindings, dbFor } from "../services/shards.js";

// Rows fetched+deleted per IN(...) statement. Kept at a value D1 handles
// comfortably as bound parameters, and Vectorize/R2 accept per call.
const BATCH = 1000;
// Ceiling on rows drained PER STORE, PER ORG, PER RUN. This is the bound that
// makes a huge deleted org safe: instead of attempting the whole thing in one
// invocation (which threw and got skipped forever for ~6k-message orgs), each
// run takes a fixed bite and the org resumes next run until it's empty. Sized
// so a typical large org (a few thousand messages) fully drains in one run,
// while a pathological one (100k+) still completes over a bounded number of
// nights without ever exceeding the worker's CPU/subrequest budget.
const MAX_PER_STORE_PER_RUN = 10_000;
// The same for the old copy of a moved organization, which goes in smaller
// pages (DROP_PAGE in services/org-move.ts).
const MAX_OLD_COPY_PER_RUN = 2_500;

/**
 * Permanently deletes organizations whose deleted_at is older than 30 days.
 * Called by the Workers cron trigger (daily). This is the right-to-erasure
 * path, so correctness and completeness matter more than speed.
 *
 * Resumable + bounded: an org's chunks (and their Vectorize vectors + FTS
 * rows) and messages (and their R2 bodies) are drained in bounded batches;
 * the org row is dropped ONLY once no heavy data remains. Every step is
 * idempotent, so a partial run simply continues next run — a failure or a
 * giant org can never again wedge the purge or strand other orgs.
 *
 * Returns the number of orgs FULLY purged this run (orgs still draining are
 * counted separately in the logs).
 */
export async function purgeDeletedOrganizations(
  env: Env,
  failures?: Array<{ id: string; error: string }>,
): Promise<number> {
  const expired = await getExpiredOrganizations(env.DB, 25);
  let purged = 0;
  let draining = 0;

  for (const { id } of expired.results) {
    try {
      // The database holding this organization's data (engram#394).
      const orgDb = await dbFor(env, id);
      // Check for an open move before touching either copy or shared
      // objects. An expired organization cannot start another move.
      const oldCopyGone = databaseBindings(env).length === 1 ||
        await withMoveCommand(env.DB, id, "erase", () => eraseOldCopy(env, id, MAX_OLD_COPY_PER_RUN));
      // ── Drain chunks: R2 text copies + Vectorize vectors + FTS rows + chunk rows
      // Copies, vectors and FTS go before the chunk rows so a mid-batch
      // failure just retries next run (deleting an already-gone object,
      // vector or row is a no-op). The rows are the only record of the
      // chunk-copy keys (engram#384), so the copies must go first.
      let chunkDone = 0;
      while (chunkDone < MAX_PER_STORE_PER_RUN) {
        const batch = await getChunkPurgeBatch(orgDb, id, BATCH);
        const rows = batch.results ?? [];
        if (rows.length === 0) break;
        const copyKeys = rows.map((r) => chunkObjectKey(r.conversation_id, r.id));
        await deleteChunkObjects(env, copyKeys);
        const vectorIds = rows.map((r) => r.vectorize_id).filter((v): v is string => !!v);
        if (vectorIds.length > 0) await deleteVectorsByIds(env, vectorIds);
        await deleteChunkRowsAndFts(
          orgDb,
          rows.map((r) => r.id),
          rows.map((r) => r.fts_rowid).filter((n): n is number => n != null),
        );
        // Second pass once the rows are gone: a chunk-copy job page read
        // before this batch can put a copy back after the first pass. The job
        // removes a copy it put after the rows went; this removes one it put
        // in between. Best-effort — the rows are gone, so a failure here
        // cannot be retried from them.
        try {
          await deleteChunkObjects(env, copyKeys);
        } catch (err) {
          console.error(
            `[purge] org ${id}: second chunk-copy delete failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        chunkDone += rows.length;
        if (rows.length < BATCH) break;
      }

      // ── Message edit history — MUST drain BEFORE messages ───────────────
      // message_revisions cascades from messages. Deleting message rows first
      // silently removes the revision rows too, taking with them the only
      // record of their R2 keys and orphaning those objects in the bucket
      // forever — after the user asked to be erased. Bounded per run like
      // every other store here.
      for (let drained = 0; drained < MAX_PER_STORE_PER_RUN; drained += BATCH) {
        const batch = await getRevisionPurgeBatch(orgDb, id, BATCH);
        const rows = batch.results ?? [];
        if (rows.length === 0) break;
        const r2Ids = rows
          .filter((r) => (r.content_encoding ?? "").startsWith("r2:"))
          .map((r) => r.id);
        if (r2Ids.length > 0) await deleteContent(env, r2Ids);
        await deleteRevisionRowsByIds(orgDb, rows.map((r) => r.id));
        if (rows.length < BATCH) break;
      }

      // ── Drain messages: R2 bodies + message rows ────────────────────────
      // R2 before the D1 rows — the message id IS the R2 key, so once the row
      // is gone the object can't be found. R2 delete throwing aborts this org
      // (caught below) and leaves it intact for retry rather than reporting an
      // erasure we didn't perform.
      let msgDone = 0;
      while (msgDone < MAX_PER_STORE_PER_RUN) {
        const batch = await getMessagePurgeBatch(orgDb, id, BATCH);
        const rows = batch.results ?? [];
        if (rows.length === 0) break;
        const r2Ids = rows.filter((r) => (r.content_encoding ?? "").startsWith("r2:")).map((r) => r.id);
        if (r2Ids.length > 0) await deleteContent(env, r2Ids);
        await deleteMessageRowsByIds(orgDb, rows.map((r) => r.id));
        msgDone += rows.length;
        if (rows.length < BATCH) break;
      }

      // ── Kept images and files (engram#829): objects, then rows ─────────
      // The rows are the only record of the object keys, so they must be
      // drained before the org row goes, like the message bodies above.
      let attachmentsLeft = 0;
      for (let drained = 0; drained < MAX_PER_STORE_PER_RUN; drained += BATCH) {
        const batch = await getAttachmentPurgeBatch(env.DB, id, BATCH);
        const ids = (batch.results ?? []).map((r) => r.id);
        attachmentsLeft = ids.length === BATCH ? 1 : 0;
        if (ids.length === 0) break;
        for (let i = 0; i < ids.length; i += 100) await env.CONTENT.delete(ids.slice(i, i + 100).map(attachmentKey));
        await deleteAttachmentRowsByIds(env.DB, ids);
        if (ids.length < BATCH) break;
      }

      // ── Finalize only when empty ────────────────────────────────────────
      const remaining = await countOrgHeavyData(orgDb, id);
      if (
        attachmentsLeft === 0 &&
        (remaining?.messages ?? 0) === 0 &&
        (remaining?.chunks ?? 0) === 0 &&
        oldCopyGone
      ) {
        // A split-out organization's conversations, tags and vault are in
        // its own database, out of reach of the cascade below (engram#394).
        if (orgDb !== env.DB) await deleteOrgDataRows(orgDb, id);
        // Drops conversations, tags, api_keys, usage, audit_log, email_log,
        // oauth tokens (cascade), and the org row — all now-small.
        await deleteOrganizationById(env.DB, id);
        purged++;
        console.log(`[purge] Fully erased org ${id}`);
      } else {
        draining++;
        console.log(
          `[purge] org ${id} draining — ${remaining?.messages ?? "?"} messages, ${remaining?.chunks ?? "?"} chunks left; continues next run`,
        );
      }
    } catch (err) {
      // Per-org isolation: leave this org intact (deleted_at set) for the next
      // run; every other expired org still gets processed this run.
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[purge] org ${id} FAILED — left intact for retry: ${msg}`);
      failures?.push({ id, error: msg });
      continue;
    }
  }

  if (draining > 0) console.log(`[purge] ${draining} org(s) still draining after this run`);
  return purged;
}

/**
 * The per-organization rows left once messages and chunks are drained, in a
 * database other than the main one, where deleting the organization's row
 * cascades to nothing (engram#394). Children first: a shard keeps the
 * foreign keys between its own tables.
 */
async function deleteOrgDataRows(db: D1Database, organizationId: string): Promise<void> {
  await db.batch(
    [
      "DELETE FROM reindex_kept WHERE organization_id = ?",
      "DELETE FROM conversation_tags WHERE organization_id = ?",
      "DELETE FROM conversations WHERE organization_id = ?",
      "DELETE FROM secrets_vault WHERE organization_id = ?",
    ].map((sql) => db.prepare(sql).bind(organizationId)),
  );
}
