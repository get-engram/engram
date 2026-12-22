/**
 * An API key's name, as it is stored, audited and shown.
 *
 * - Absent or null: "default".
 * - Not a string (an object, an array, a number): refused, so the caller
 *   answers 400 invalid_name. D1 stores an array of byte values as a BLOB,
 *   and a key named with a million of them wrote about 2 MB to api_keys and
 *   as much again to the audit log.
 * - Control characters, bidirectional formatting characters and lone
 *   surrogates are removed and the rest trimmed. Blank becomes "default".
 * - At most KEY_NAME_MAX code points. A longer name is cut, never refused:
 *   the dashboard's Rotate sends the old key's name back, and a seat key is
 *   named "Seat — <email>". The cut never leaves half a character.
 */
export const KEY_NAME_MAX = 100;

// C0 and C1 controls, DEL, and the bidirectional marks, embeddings,
// overrides and isolates.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function keyName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "default";
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(HIDDEN, "").replace(LONE_SURROGATE, "").trim();
  if (!cleaned) return "default";
  // KEY_NAME_MAX code points take at most twice as many UTF-16 units, and a
  // pair split by this slice lands after them, so it is never kept.
  return Array.from(cleaned.slice(0, 2 * KEY_NAME_MAX)).slice(0, KEY_NAME_MAX).join("");
}
