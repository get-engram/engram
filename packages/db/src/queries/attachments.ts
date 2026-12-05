/**
 * Kept images and files (engram#829, migration 0057). The worker's
 * services/attachments.ts owns the rest; these two serve the purge cron,
 * which reaches D1 only through this package.
 */

/** One bounded page of an erased org's files. The id is also the R2 key's tail. */
export function getAttachmentPurgeBatch(db: D1Database, organizationId: string, limit: number) {
  return db
    .prepare("SELECT id FROM attachments INDEXED BY idx_attachments_org WHERE organization_id = ? LIMIT ?")
    .bind(organizationId, limit)
    .all<{ id: string }>();
}

/** Rows only: their R2 objects must already be gone. */
export function deleteAttachmentRowsByIds(db: D1Database, ids: string[]) {
  if (ids.length === 0) return Promise.resolve(null);
  return db
    .prepare(`DELETE FROM attachments WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .run();
}
