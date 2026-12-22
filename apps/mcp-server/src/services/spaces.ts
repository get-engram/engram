import { isSeatMember } from "../mcp/auth-kind.js";
import type { AuthContext } from "../types.js";

/**
 * Shared vs private memory spaces (engram#264).
 *
 * Model: every conversation is 'shared' (org-wide — the default and the
 * pre-#264 behavior) or 'private' to the seat that created it. Owner
 * keys and OAuth connections have no seat (seatId null); their private
 * conversations carry seat_id NULL, so "same identity" means seat ids
 * match including the null case. Org data export remains org-wide (the
 * account owner's GDPR surface).
 */

export interface ConversationVisibilityRow {
  visibility?: string | null;
  seat_id?: string | null;
}

export function canAccessConversation(
  auth: AuthContext,
  conv: ConversationVisibilityRow,
): boolean {
  if (auth.isAdmin) return true;
  if ((conv.visibility ?? "shared") !== "private") return true;
  return (conv.seat_id ?? null) === (auth.seatId ?? null);
}

/**
 * Whether the caller may delete a conversation, or edit or delete its
 * messages or files: the seat that started it, or the account owner (owner
 * keys and the owner's connected apps carry no seat), and only for a
 * conversation the caller can see. Everyone else who can see it gets
 * CONVERSATION_MODIFY_REFUSAL. A seat whose role is admin has a member's
 * rights here until the owner decides what admins may do.
 *
 * conversations.seat_id is the seat that started the conversation, NULL for
 * the owner's: a member never changes the owner's conversations, the
 * organization's default Memory included, nor another member's.
 */
export function canModifyConversation(
  auth: AuthContext,
  conv: ConversationVisibilityRow,
): boolean {
  if (!canAccessConversation(auth, conv)) return false;
  if (auth.isAdmin) return true;
  if (!isSeatMember(auth)) return true;
  return (conv.seat_id ?? null) === auth.seatId;
}

/** Normalize + validate a requested visibility value. */
export function parseVisibility(
  value: unknown,
): "shared" | "private" | undefined {
  if (value === "shared" || value === "private") return value;
  return undefined;
}
