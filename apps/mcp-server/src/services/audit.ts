import { generateId } from "@getengram/shared";
import { insertAuditLog } from "@getengram/db";

export type AuditAction =
  | "search"
  | "conversation.create"
  | "conversation.read"
  | "conversation.list"
  | "conversation.delete"
  | "conversation.retention_purge"
  | "messages.append"
  | "message.update"
  | "message.delete"
  | "attachment.create"
  | "attachment.delete"
  | "account.update_email"
  | "account.delete"
  | "account.restore"
  | "privacy.update"
  | "data.export"
  | "auth.success"
  | "auth.failure"
  | "vault.resolve"
  | "vault.set"
  | "vault.get"
  | "vault.list"
  | "vault.delete"
  | "subscription.status"
  | "subscription.portal"
  | "subscription.checkout"
  | "subscription.upgrade_redirect"
  | "oauth.connection.revoked"
  | "seat.accepted"
  // An invite link presented by someone other than the invited address —
  // the signature of a forwarded or leaked invite.
  | "seat.accept_rejected"
  // The owner's side of a seat's life (engram#898): ids and role only,
  // never the invited address.
  | "seat.invited"
  | "seat.invite_resent"
  | "seat.role_changed"
  | "seat.removed"
  // Identity-layer actions (engram#475 audit). The entire api_keys lifecycle
  // and every org-email change were previously unaudited — the Oct 2026
  // lockout had to be reconstructed from timestamps.
  | "key.create"
  | "key.revoke"
  | "org.email_link"
  | "account.set_password"
  | "signup.claim_required"
  // Self-service claim (follow-up to #476). `signup.claim_required` is written
  // once per attempted link send (metadata: sub, via, delivered) — not per
  // gate hit. `org.claimed` is the one row that explains how a sign-in came to
  // own a pre-existing org without support touching it.
  | "org.claimed"
  | "student.verify_sent"
  | "student.verified"
  | "student.expired"
  // Privileged operator actions against a specific user org. Previously the
  // admin surface wrote nothing to the audit log despite logging every user
  // action — a SOC 2 / breach-review gap. Actor recorded as "admin", org is
  // the real target org id (org-agnostic operator actions log to console
  // instead, since audit_log is org-scoped by an enforced FK).
  | "admin.user.delete"
  | "admin.user.tier_change"
  | "admin.user.retention_change"
  | "admin.user.grant_pro"
  // Per-key revoke by support (engram#506) — the proportionate response to
  // "I leaked one key", instead of soft-deleting the whole org.
  | "admin.key.revoke"
  // A message body rebuilt from the search index after its R2 object went
  // missing (engram#541). Metadata records the source chunk id and the
  // character count — never the text.
  | "admin.message.restore"
  // The same rebuild, run by the service itself just before a reindex
  // replaces the chunks it is rebuilt from (engram#572). No key: the user's
  // edit or delete triggered it, but did not ask for it.
  | "message.restore"
  // A reindex after an edit or delete that was not applied because a body
  // in the window could not be read or rebuilt (engram#572): the window's
  // old chunks are the last copy of that message's words, so they were
  // kept. Metadata names the messages and chunks — never the text. Each one
  // is a window whose search is stale until the body is restored.
  | "index.reindex_kept"
  // Declared ahead of the changes that write them, so none of those changes
  // has to edit this union.
  | "key.rename"
  | "message.revisions.read"
  | "conversation.visibility.update"
  | "subscription.capacity"
  | "billing.team_change"
  | "billing.team_change_pending"
  | "billing.seat_anomaly"
  | "admin.user.education_set"
  | "admin.user.education_cleared";

/**
 * The longest string an audit row keeps: resource_id, and each top-level
 * string value in metadata, are clipped to it. Several are chosen by the
 * caller (get_conversation's conversation_id, vault_get's name, a REST path
 * segment) and were written whole, so one call could put a 100,000-character
 * value in a row the audit log keeps for 90 days. At least
 * MAX_SEARCH_QUERY_CHARS, so a search row still holds its whole query.
 */
export const AUDIT_STRING_MAX = 4_096;

/**
 * `value` cut to at most AUDIT_STRING_MAX UTF-16 code units. A cut that
 * would separate the halves of a surrogate pair moves back one unit, so the
 * kept text never ends in half a character.
 */
export function clipAuditString(value: string): string {
  if (value.length <= AUDIT_STRING_MAX) return value;
  const last = value.charCodeAt(AUDIT_STRING_MAX - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? AUDIT_STRING_MAX - 1 : AUDIT_STRING_MAX;
  return value.slice(0, end);
}

/**
 * The most characters an array or object in an audit row's metadata may take
 * as JSON. Above it, the value is replaced by a note of its type and size.
 * Arrays the server builds stay well under it: index.reindex_kept's message
 * and chunk ids, as many as one reindex window holds, come to about 15,000.
 */
export const AUDIT_VALUE_JSON_MAX = 32_768;

/**
 * One metadata value, bounded. A string is clipped to AUDIT_STRING_MAX. An
 * array or object whose JSON is over AUDIT_VALUE_JSON_MAX, or can't be
 * written as JSON at all, becomes `{clipped: true, type, chars}`. Numbers,
 * booleans and null are kept.
 *
 * Values that aren't strings need this too. Without it, a key minted with
 * the name `[0, 0, …]`, an array of a million numbers, wrote a row of about
 * 2 MB. D1 also accepts such an array as a BLOB for the key row itself.
 */
function clipAuditValue(value: unknown): unknown {
  if (typeof value === "string") return clipAuditString(value);
  if (value === null || typeof value !== "object") return value;
  const type = Array.isArray(value) ? "array" : "object";
  let chars: number;
  try {
    chars = JSON.stringify(value)?.length ?? 0;
  } catch {
    return { clipped: true, type, chars: null };
  }
  return chars <= AUDIT_VALUE_JSON_MAX ? value : { clipped: true, type, chars };
}

function clipMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, clipAuditValue(value)]));
}

/**
 * resource_id as text of at most AUDIT_STRING_MAX, or null. Callers pass a
 * string. Anything else is a value nobody checked, and is kept as bounded
 * text: a number as its digits, anything else as its JSON. It never reaches
 * D1 as a BLOB.
 */
function auditResourceId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return clipAuditString(value);
  try {
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return typeof text === "string" ? clipAuditString(text) : null;
  } catch {
    return null;
  }
}

/**
 * Audit log entry. Never throws — audit logging should not break the
 * request if it fails — but callers MUST await it. The /mcp endpoint uses
 * a stateless transport (no ctx.waitUntil wiring through tool handlers);
 * a truly fire-and-forget call here is a race against the Workers runtime
 * tearing down the request right after the response is returned, and
 * loses that race far more often than not — in production this silently
 * dropped nearly every "search" and "messages.append" audit entry while
 * "conversation.read"/"conversation.list" (whose handlers await other
 * work first, giving the write a head start) mostly survived. Awaiting
 * costs one D1 round trip per call; that's the price of the log existing.
 */
export async function audit(
  db: D1Database,
  organizationId: string,
  apiKeyId: string | null,
  action: AuditAction,
  resourceType?: string,
  resourceId?: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await insertAuditLog(db, {
    id: generateId("aud"),
    organizationId,
    apiKeyId,
    action,
    resourceType: resourceType ?? null,
    resourceId: auditResourceId(resourceId),
    metadata: clipMetadata(metadata ?? {}),
  }).catch((err) => {
    console.error(`[audit] Failed to log ${action}:`, err);
  });
}
