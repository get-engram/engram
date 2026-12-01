/**
 * reindex_kept — held-back reindexes, kept until applied (engram#575).
 * See migration 0053.
 */

export interface ReindexKeptRow {
  id: string;
  organization_id: string;
  conversation_id: string;
  trigger: "edit" | "delete";
  message_id: string;
  sequence: number;
  role: string;
  /** JSON array of message ids. */
  unreadable: string;
  /** JSON array of chunk ids. */
  kept_chunks: string;
  created_at: string;
  resolved_at: string | null;
  resolution: string | null;
}

export function insertReindexKept(
  db: D1Database,
  params: {
    id: string;
    organizationId: string;
    conversationId: string;
    trigger: "edit" | "delete";
    messageId: string;
    sequence: number;
    role: string;
    unreadable: string[];
    keptChunks: string[];
  },
) {
  return db
    .prepare(
      `INSERT INTO reindex_kept
         (id, organization_id, conversation_id, trigger, message_id, sequence, role, unreadable, kept_chunks)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      params.id,
      params.organizationId,
      params.conversationId,
      params.trigger,
      params.messageId,
      params.sequence,
      params.role,
      JSON.stringify(params.unreadable),
      JSON.stringify(params.keptChunks),
    )
    .run();
}

/**
 * Unapplied records of one organization (or one of its conversations),
 * oldest first, at most `limit`. `after` is the last conversation id a
 * previous page ended on: whole conversations are paged, never split.
 */
export function listOpenReindexKept(
  db: D1Database,
  organizationId: string,
  opts: { conversationId?: string; after?: string; limit: number },
) {
  const where = ["organization_id = ?", "resolved_at IS NULL"];
  const binds: unknown[] = [organizationId];
  if (opts.conversationId) {
    where.push("conversation_id = ?");
    binds.push(opts.conversationId);
  }
  if (opts.after) {
    where.push("conversation_id > ?");
    binds.push(opts.after);
  }
  return db
    .prepare(
      `SELECT * FROM reindex_kept INDEXED BY idx_reindex_kept_open
        WHERE ${where.join(" AND ")}
        ORDER BY conversation_id, created_at, id
        LIMIT ?`,
    )
    .bind(...binds, opts.limit)
    .all<ReindexKeptRow>();
}

export function resolveReindexKept(
  db: D1Database,
  id: string,
  organizationId: string,
  resolution: string,
) {
  return db
    .prepare(
      `UPDATE reindex_kept SET resolved_at = datetime('now'), resolution = ?
        WHERE id = ? AND organization_id = ? AND resolved_at IS NULL`,
    )
    .bind(resolution, id, organizationId)
    .run();
}
