import { accountPlan } from "./capacity.js";
import {
  ATTACHMENT_MAX_FILE_BYTES,
  TIER_LIMITS,
  generateId,
  isPaidTier,
  type AttachmentMediaType,
  type Tier,
} from "@getengram/shared";
import { attachmentSig, attachmentSigValid } from "./secrets.js";
import type { Env } from "../types.js";

/**
 * Images and files kept byte for byte on paid plans (engram#829).
 *
 * The bytes are an R2 object in CONTENT at `attachments/<id>`; the
 * `attachments` row (migration 0057) is what is known about them. A message
 * names its files in its note — `[image attached: PNG, 312 KB, id att_…]` —
 * and storing that message links the rows to it (linkAttachments).
 *
 * The row is the only record of the object's key, so every delete removes
 * the object first and the row after: a failure in between leaves a row
 * pointing at nothing, which reads as "missing" and is retried, never an
 * object nobody can find.
 */

const PREFIX = "attachments/";
export const attachmentKey = (id: string) => PREFIX + id;

/** An attachment id as it appears in a note. */
export const ATTACHMENT_ID_RE = /att_[A-Za-z0-9_-]{21}/g;

/** Uploads not used by any message for this long are removed nightly. */
export const UNLINKED_GRACE_HOURS = 24;

/** Where a signed link points when no request gives the origin (MCP tools). */
export const PUBLIC_ORIGIN = "https://mcp.getengram.app";

/** How long a signed link to a file works. */
export const SIGNED_URL_TTL_SECONDS = 15 * 60;

export interface AttachmentRow {
  id: string;
  organization_id: string;
  conversation_id: string;
  message_id: string | null;
  media_type: string;
  filename: string | null;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

/** What callers are shown: the row less the organization. */
export function publicAttachment(row: AttachmentRow) {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    message_id: row.message_id,
    media_type: row.media_type,
    filename: row.filename,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    created_at: row.created_at,
    note: attachmentNoteFor(row),
  };
}

// ── What a file is ──────────────────────────────────────────────────────────

/**
 * The file's real type from its first bytes. A name or a claimed
 * Content-Type is never trusted: an executable called photo.png is refused.
 */
export function sniffMediaType(bytes: Uint8Array): AttachmentMediaType | null {
  const b = bytes;
  const at = (i: number, ...want: number[]) => want.every((v, k) => b[i + k] === v);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61)))
    return "image/gif";
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (b.length >= 5 && at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  return null;
}

function sizeText(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * The note a message carries for a kept file, in the CLI's format
 * (apps/cli/src/attachment-notes.ts) with the id added:
 * `[image attached: PNG, 312 KB, id att_…]`, `[file attached: report.pdf, 1.2 MB, id att_…]`.
 */
export function attachmentNoteFor(row: Pick<AttachmentRow, "id" | "media_type" | "filename" | "size_bytes">): string {
  const image = row.media_type.startsWith("image/");
  const name = row.filename?.replace(/[\][\r\n]+/g, " ").trim().slice(0, 120);
  const first = name || (row.media_type.split("/").pop() ?? "").toUpperCase();
  return `[${image ? "image" : "file"} attached: ${first}, ${sizeText(row.size_bytes)}, id ${row.id}]`;
}

/** A file name as given, made safe to store and to put in a header. */
export function cleanFilename(name: string | null | undefined): string | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f"]+/g, "").trim().slice(0, 200);
  return clean || null;
}

// ── Plan limits ─────────────────────────────────────────────────────────────

/** Bytes of files the plan keeps in total. 0 = notes only, -1 = unlimited. */
export function attachmentLimitFor(tier: string, seatLimit?: number | null): number {
  if (!isPaidTier(tier)) return 0;
  const base = TIER_LIMITS[tier as Tier].attachment_bytes;
  if (base <= 0) return base;
  return TIER_LIMITS[tier as Tier].seats === -1 ? base * Math.max(1, seatLimit ?? 1) : base;
}

export async function attachmentBytesUsed(db: D1Database, organizationId: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM attachments INDEXED BY idx_attachments_org WHERE organization_id = ?",
    )
    .bind(organizationId)
    .first<{ used: number }>();
  return row?.used ?? 0;
}

export async function attachmentUsage(db: D1Database, organizationId: string, tier: string, seatLimit?: number | null) {
  const limit = attachmentLimitFor(tier, seatLimit) + ((await accountPlan(db,organizationId,tier))?.files ?? 0);
  const used = limit === 0 ? 0 : await attachmentBytesUsed(db, organizationId);
  return { used_bytes: used, limit_bytes: limit, max_file_bytes: ATTACHMENT_MAX_FILE_BYTES };
}

// ── Writing ─────────────────────────────────────────────────────────────────

export type StoreAttachmentResult =
  | { ok: true; attachment: AttachmentRow; existing: boolean }
  | { ok: false; status: 400 | 402 | 413 | 415; error: string; message: string; used?: number; limit?: number };

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Keep one file for a conversation the caller has already been checked
 * against. The same bytes sent again for the same conversation, before a
 * message has used them, return the first upload: a retry stores nothing
 * twice.
 */
export async function storeAttachment(
  env: Env,
  input: {
    organizationId: string;
    tier: string;
    seatLimit?: number | null;
    conversationId: string;
    bytes: Uint8Array;
    filename?: string | null;
  },
): Promise<StoreAttachmentResult> {
  const { organizationId, conversationId, bytes } = input;
  const limit = attachmentLimitFor(input.tier, input.seatLimit) + ((await accountPlan(env.DB,organizationId,input.tier))?.files ?? 0);
  if (limit === 0) {
    return {
      ok: false,
      status: 402,
      error: "plan_required",
      message: "Keeping images and files is part of every paid plan. The Free plan keeps a note of each file.",
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, status: 400, error: "empty_file", message: "The file is empty." };
  }
  if (bytes.byteLength > ATTACHMENT_MAX_FILE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: "file_too_large",
      message: `Files up to ${sizeText(ATTACHMENT_MAX_FILE_BYTES)} are kept; this one is ${sizeText(bytes.byteLength)}.`,
      limit: ATTACHMENT_MAX_FILE_BYTES,
    };
  }
  const mediaType = sniffMediaType(bytes);
  if (!mediaType) {
    return {
      ok: false,
      status: 415,
      error: "unsupported_type",
      message: "PNG, JPEG, GIF, WebP and PDF files are kept. This file is none of those.",
    };
  }

  const sha256 = await sha256Hex(bytes);
  const retry = await env.DB.prepare(
    `SELECT * FROM attachments INDEXED BY idx_attachments_conv
     WHERE conversation_id = ? AND sha256 = ? AND organization_id = ? AND message_id IS NULL
     LIMIT 1`,
  )
    .bind(conversationId, sha256, organizationId)
    .first<AttachmentRow>();
  if (retry) return { ok: true, attachment: retry, existing: true };

  const used = limit < 0 ? 0 : await attachmentBytesUsed(env.DB, organizationId);
  if (limit > 0 && used + bytes.byteLength > limit) return storageFull(used, limit);

  const row: AttachmentRow = {
    id: generateId("att"),
    organization_id: organizationId,
    conversation_id: conversationId,
    message_id: null,
    media_type: mediaType,
    filename: cleanFilename(input.filename),
    size_bytes: bytes.byteLength,
    sha256,
    created_at: new Date().toISOString().replace("T", " ").slice(0, 19),
  };

  // The object first: a row must never name an object that was not written.
  await env.CONTENT.put(attachmentKey(row.id), bytes, {
    httpMetadata: { contentType: mediaType },
    sha256,
  });

  // The total is checked again in the insert itself, so two uploads at once
  // can't both squeeze under the limit.
  let inserted = 0;
  try {
    const res = await env.DB.prepare(
      `INSERT INTO attachments (id, organization_id, conversation_id, message_id, media_type, filename, size_bytes, sha256, created_at)
       SELECT ?, ?, ?, NULL, ?, ?, ?, ?, ?
       WHERE ? < 0 OR (SELECT COALESCE(SUM(size_bytes), 0) FROM attachments INDEXED BY idx_attachments_org WHERE organization_id = ?) + ? <= ?`,
    )
      .bind(
        row.id,
        organizationId,
        conversationId,
        mediaType,
        row.filename,
        row.size_bytes,
        sha256,
        row.created_at,
        limit,
        organizationId,
        row.size_bytes,
        limit,
      )
      .run();
    inserted = (res.meta as { changes?: number }).changes ?? 0;
  } catch (err) {
    await env.CONTENT.delete(attachmentKey(row.id)).catch(() => {});
    throw err;
  }
  if (inserted === 0) {
    await env.CONTENT.delete(attachmentKey(row.id)).catch(() => {});
    return storageFull(await attachmentBytesUsed(env.DB, organizationId), limit);
  }
  return { ok: true, attachment: row, existing: false };
}

function storageFull(used: number, limit: number): StoreAttachmentResult {
  return {
    ok: false,
    status: 402,
    error: "attachment_storage_full",
    message: `File storage is full: ${sizeText(used)} of ${sizeText(limit)} used. Delete conversations with files to make room.`,
    used,
    limit,
  };
}

/**
 * Tie the uploads a stored message names to that message. Only rows of the
 * same organization and conversation that no message has claimed yet: a
 * note copied into another conversation does not take the file with it.
 * Best-effort — an unlinked row is kept a day before the sweep looks at it.
 */
export async function linkAttachments(
  db: D1Database,
  organizationId: string,
  conversationId: string,
  messages: ReadonlyArray<{ id: string; content: string }>,
): Promise<number> {
  const stmts: D1PreparedStatement[] = [];
  for (const m of messages) {
    const ids = [...new Set(m.content.match(ATTACHMENT_ID_RE) ?? [])];
    for (const id of ids) {
      stmts.push(
        db
          .prepare(
            "UPDATE attachments SET message_id = ? WHERE id = ? AND organization_id = ? AND conversation_id = ? AND message_id IS NULL",
          )
          .bind(m.id, id, organizationId, conversationId),
      );
    }
  }
  if (stmts.length === 0) return 0;
  const results = await db.batch(stmts);
  return results.reduce((n, r) => n + ((r.meta as { changes?: number }).changes ?? 0), 0);
}

// ── Reading ─────────────────────────────────────────────────────────────────

export async function getAttachment(
  db: D1Database,
  organizationId: string,
  id: string,
): Promise<AttachmentRow | null> {
  return db
    .prepare("SELECT * FROM attachments WHERE id = ? AND organization_id = ?")
    .bind(id, organizationId)
    .first<AttachmentRow>();
}

export async function listConversationAttachments(
  db: D1Database,
  organizationId: string,
  conversationId: string,
): Promise<AttachmentRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM attachments INDEXED BY idx_attachments_conv
       WHERE conversation_id = ? AND organization_id = ?
       ORDER BY created_at, id`,
    )
    .bind(conversationId, organizationId)
    .all<AttachmentRow>();
  return res.results ?? [];
}

/** Every file of an organization, a page at a time (export). */
export async function listOrgAttachmentsPage(
  db: D1Database,
  organizationId: string,
  after: string,
  limit: number,
): Promise<AttachmentRow[]> {
  const res = await db
    .prepare("SELECT * FROM attachments WHERE organization_id = ? AND id > ? ORDER BY id LIMIT ?")
    .bind(organizationId, after, limit)
    .all<AttachmentRow>();
  return res.results ?? [];
}

// ── Signed links ────────────────────────────────────────────────────────────

/**
 * A link to one file that works without an API key for SIGNED_URL_TTL_SECONDS,
 * for an AI app or a browser that can't send one. Null when no signing key is
 * set. The link carries no organization: the id alone names the file.
 */
export async function signedAttachmentUrl(
  env: Env,
  origin: string,
  id: string,
  nowMs = Date.now(),
): Promise<{ url: string; expires_at: string } | null> {
  const exp = Math.floor(nowMs / 1000) + SIGNED_URL_TTL_SECONDS;
  const sig = await attachmentSig(env, id, exp);
  if (!sig) return null;
  return {
    url: `${origin}/files/${encodeURIComponent(id)}?exp=${exp}&sig=${sig}`,
    expires_at: new Date(exp * 1000).toISOString(),
  };
}

export async function signedAttachmentValid(
  env: Env,
  id: string,
  exp: string | undefined,
  sig: string | undefined,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!exp || !sig || !/^\d{1,12}$/.test(exp)) return false;
  if (Number(exp) * 1000 < nowMs) return false;
  return attachmentSigValid(env, id, Number(exp), sig);
}

/**
 * A conversation's files grouped by the message that names them, each with a
 * signed link, for get_conversation. Unlinked uploads are left out.
 */
export async function attachmentsByMessage(
  env: Env,
  organizationId: string,
  conversationId: string,
  origin = PUBLIC_ORIGIN,
): Promise<Map<string, Array<ReturnType<typeof publicAttachment> & { url?: string; url_expires_at?: string }>>> {
  const rows = await listConversationAttachments(env.DB, organizationId, conversationId);
  const out = new Map<string, Array<ReturnType<typeof publicAttachment> & { url?: string; url_expires_at?: string }>>();
  for (const row of rows) {
    if (!row.message_id) continue;
    const link = await signedAttachmentUrl(env, origin, row.id);
    const item = { ...publicAttachment(row), ...(link ? { url: link.url, url_expires_at: link.expires_at } : {}) };
    out.set(row.message_id, [...(out.get(row.message_id) ?? []), item]);
  }
  return out;
}

// ── Deleting ────────────────────────────────────────────────────────────────

/** Objects first, rows after (see the top of this file). Throws if R2 does. */
async function deleteRows(env: Env, rows: ReadonlyArray<Pick<AttachmentRow, "id">>): Promise<number> {
  let done = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const ids = rows.slice(i, i + 100).map((r) => r.id);
    await env.CONTENT.delete(ids.map(attachmentKey));
    await env.DB.prepare(`DELETE FROM attachments WHERE id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids)
      .run();
    done += ids.length;
  }
  return done;
}

export async function deleteAttachment(env: Env, organizationId: string, id: string): Promise<boolean> {
  const row = await getAttachment(env.DB, organizationId, id);
  if (!row) return false;
  await deleteRows(env, [row]);
  return true;
}

export async function deleteMessageAttachments(
  env: Env,
  organizationId: string,
  messageId: string,
): Promise<number> {
  const res = await env.DB.prepare(
    "SELECT id FROM attachments INDEXED BY idx_attachments_msg WHERE message_id = ? AND organization_id = ?",
  )
    .bind(messageId, organizationId)
    .all<{ id: string }>();
  return deleteRows(env, res.results ?? []);
}

export async function deleteConversationAttachments(
  env: Env,
  organizationId: string,
  conversationId: string,
): Promise<number> {
  const res = await env.DB.prepare(
    "SELECT id FROM attachments INDEXED BY idx_attachments_conv WHERE conversation_id = ? AND organization_id = ?",
  )
    .bind(conversationId, organizationId)
    .all<{ id: string }>();
  return deleteRows(env, res.results ?? []);
}

/**
 * Nightly: uploads no message used within UNLINKED_GRACE_HOURS, and files
 * whose conversation is gone (a delete that stopped between its steps).
 */
export async function sweepAttachments(env: Env, limit = 500): Promise<{ unlinked: number; orphaned: number }> {
  const unlinked = await env.DB.prepare(
    `SELECT id FROM attachments INDEXED BY idx_attachments_unlinked
     WHERE message_id IS NULL AND created_at < datetime('now', ?)
     LIMIT ?`,
  )
    .bind(`-${UNLINKED_GRACE_HOURS} hours`, limit)
    .all<{ id: string }>();
  // Attachment rows stay in the main database for every organization, but
  // an organization split out (engram#394) has its conversations in its own
  // database, where this join can't see them: its files are left alone here.
  // Its deletes remove its files themselves, and its purge drains them.
  const orphans = await env.DB.prepare(
    `SELECT a.id FROM attachments a
     WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = a.conversation_id)
       AND a.organization_id NOT IN
         (SELECT organization_id FROM org_databases WHERE binding <> 'DB' OR state <> 'live')
     LIMIT ?`,
  )
    .bind(limit)
    .all<{ id: string }>();
  return {
    unlinked: await deleteRows(env, unlinked.results ?? []),
    orphaned: await deleteRows(env, orphans.results ?? []),
  };
}
