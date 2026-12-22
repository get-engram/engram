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
  | "index.reindex_kept";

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
    resourceId: resourceId ?? null,
    metadata: metadata ?? {},
  }).catch((err) => {
    console.error(`[audit] Failed to log ${action}:`, err);
  });
}
