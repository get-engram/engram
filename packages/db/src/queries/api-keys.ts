/**
 * Mint a key row. `seatId` binds the key to a Team member's seat; a key
 * minted by a seat member MUST carry that seat (engram#441) — a null-seat key
 * authenticates as the organization owner, so letting a member mint one was
 * a privilege escalation. Owner-minted keys pass null.
 *
 * minted_seat_id is written on every insert (migration 0066): the seat the
 * key was made for, or NULL for an owner key. It never changes, and a key
 * made for a seat that no longer has one is refused, never promoted.
 */
export function insertApiKey(
  db: D1Database,
  id: string,
  organizationId: string,
  keyHash: string,
  keyPrefix: string,
  name: string,
  scopes: string = "read,write,search,delete",
  seatId: string | null = null
) {
  return db
    .prepare(
      "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id, minted_seat_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(id, organizationId, keyHash, keyPrefix, name, scopes, seatId, seatId)
    .run();
}

/**
 * True when a conditional write changed anything. D1 counts the rows that
 * triggers and foreign-key actions change in meta.changes too (a seat-key
 * insert can report 2, a seat delete with two live keys 5), so a write is
 * judged as 0 against more than 0, never against an exact count.
 */
export function rowsChanged(result: { meta?: { changes?: number } } | null | undefined): boolean {
  return (result?.meta?.changes ?? 0) > 0;
}

/**
 * The INSERT for a key minted through POST /api/keys, made from the caller's
 * own key row, so it inserts nothing unless that key is still live when the
 * statement runs. An owner's key must still be an owner key. A member's key
 * must still be bound to their seat, which must still exist in this
 * organization, and the new key gets that seat. A caller removed or revoked
 * while the request was in flight gets no key (rowsChanged is false).
 */
export function mintApiKeyStatement(
  db: D1Database,
  key: {
    callerKeyId: string;
    organizationId: string;
    seatId: string | null;
    id: string;
    keyHash: string;
    keyPrefix: string;
    name: string;
    scopes: string;
  },
): D1PreparedStatement {
  if (key.seatId === null) {
    return db
      .prepare(
        `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id, minted_seat_id)
         SELECT ?, c.organization_id, ?, ?, ?, ?, NULL, NULL
           FROM api_keys c
          WHERE c.id = ? AND +c.organization_id = ?
            AND c.seat_id IS NULL AND c.minted_seat_id IS NULL
            AND c.revoked_at IS NULL
            AND (c.expires_at IS NULL OR c.expires_at > datetime('now'))`
      )
      .bind(key.id, key.keyHash, key.keyPrefix, key.name, key.scopes, key.callerKeyId, key.organizationId);
  }
  return db
    .prepare(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id, minted_seat_id)
       SELECT ?, s.organization_id, ?, ?, ?, ?, s.id, s.id
         FROM seats s
         JOIN api_keys c ON c.seat_id = s.id AND +c.organization_id = +s.organization_id
        WHERE s.id = ? AND +s.organization_id = ? AND c.id = ?
          AND c.revoked_at IS NULL
          AND (c.expires_at IS NULL OR c.expires_at > datetime('now'))`
    )
    .bind(key.id, key.keyHash, key.keyPrefix, key.name, key.scopes, key.seatId, key.organizationId, key.callerKeyId);
}

/**
 * Single-query auth lookup: joins api_keys → organizations to return
 * key ID, org ID, and tier in one D1 round trip.
 *
 * A key with no seat is the owner's, so two kinds of seat key are refused
 * outright rather than read that way (engram#898): one made for a seat it no
 * longer has (seat_id blanked, minted_seat_id set), and one whose seat row is
 * missing or belongs to another organization. The seats join is a primary
 * key seek. The unary + on organization_id keeps the planner off
 * idx_seats_org, which statistics showing about one seat per org could make
 * it prefer, after which it would read every seat of a big team per request.
 */
export function getApiKeyWithOrg(db: D1Database, keyHash: string) {
  return db
    .prepare(
      `SELECT k.id AS key_id, k.organization_id, k.scopes, k.seat_id, o.tier
       FROM api_keys k
       JOIN organizations o ON o.id = k.organization_id
       LEFT JOIN seats s ON s.id = k.seat_id AND +s.organization_id = k.organization_id
       WHERE k.key_hash = ?
         AND k.revoked_at IS NULL
         AND (k.expires_at IS NULL OR k.expires_at > datetime('now'))
         AND (k.seat_id IS NOT NULL OR k.minted_seat_id IS NULL)
         AND (k.seat_id IS NULL OR s.id IS NOT NULL)`
    )
    .bind(keyHash)
    .first<{ key_id: string; organization_id: string; scopes: string; seat_id: string | null; tier: string }>();
}

export function updateApiKeyLastUsed(db: D1Database, id: string) {
  return db
    .prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?")
    .bind(id)
    .run();
}

/**
 * Live keys for the org. With `seatId`, only that seat's own keys — a Team
 * member never sees the owner's (or another member's) credentials, not even
 * as prefixes (engram#441).
 */
export function getApiKeysByOrg(
  db: D1Database,
  organizationId: string,
  opts: { seatId?: string | null } = {}
) {
  if (opts.seatId) {
    return db
      .prepare(
        "SELECT id, key_prefix AS prefix, name, scopes, expires_at, last_used_at, created_at FROM api_keys WHERE organization_id = ? AND seat_id = ? AND revoked_at IS NULL ORDER BY created_at"
      )
      .bind(organizationId, opts.seatId)
      .all();
  }
  return db
    .prepare(
      "SELECT id, key_prefix AS prefix, name, scopes, expires_at, last_used_at, created_at FROM api_keys WHERE organization_id = ? AND revoked_at IS NULL ORDER BY created_at"
    )
    .bind(organizationId)
    .all();
}

/** One key's ownership facts, org-scoped. Used by the revoke guards. */
export function getApiKeyById(db: D1Database, id: string, organizationId: string) {
  return db
    .prepare("SELECT id, seat_id, revoked_at FROM api_keys WHERE id = ? AND organization_id = ?")
    .bind(id, organizationId)
    .first<{ id: string; seat_id: string | null; revoked_at: string | null }>();
}

/**
 * Operator view of an org's keys, revoked ones included. Never the hash —
 * the prefix is enough for support to match what a user is looking at.
 */
export function listApiKeysForAdmin(db: D1Database, organizationId: string) {
  return db
    .prepare(
      "SELECT id, key_prefix AS prefix, name, scopes, seat_id, minted_seat_id, expires_at, last_used_at, created_at, revoked_at FROM api_keys WHERE organization_id = ? ORDER BY created_at"
    )
    .bind(organizationId)
    .all<{
      id: string;
      prefix: string;
      name: string;
      scopes: string;
      seat_id: string | null;
      /** The seat the key was made for; set with a NULL seat_id once that seat is removed. */
      minted_seat_id: string | null;
      expires_at: string | null;
      last_used_at: string | null;
      created_at: string;
      revoked_at: string | null;
    }>();
}

export function getApiKeyCount(db: D1Database, organizationId: string) {
  return db
    .prepare("SELECT COUNT(*) as count FROM api_keys WHERE organization_id = ? AND revoked_at IS NULL")
    .bind(organizationId)
    .first<{ count: number }>();
}

export function revokeApiKey(db: D1Database, id: string, organizationId: string) {
  return db
    .prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE id = ? AND organization_id = ?")
    .bind(id, organizationId)
    .run();
}

/**
 * Revoke ALL of an org's API keys at once. Used on the admin/compliance
 * deletion paths so a "deleted" account's keys stop authenticating
 * immediately — the auth join deliberately does NOT check deleted_at (that
 * would break the self-service /restore path, which re-authenticates with the
 * same key), so cutting access on those paths has to be an explicit revoke.
 */
export function revokeApiKeysByOrg(db: D1Database, organizationId: string) {
  return db
    .prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE organization_id = ? AND revoked_at IS NULL")
    .bind(organizationId)
    .run();
}

/** Most hashes one getOwnedKeyHashes call takes. D1 binds at most 100
 *  parameters; this leaves room for the organization and seat. */
export const MAX_OWNED_KEY_HASHES = 50;

/**
 * Which of `keyHashes` are this account's own keys: same organization and
 * same seat (null for the owner), revoked and expired keys included
 * (engram#594). The CLI daemon queues captures under the key that was signed
 * in when they were made. When the signed-in key changes, it asks with the
 * new key which of the earlier ones were this account's, so a rotated key's
 * queue follows the account. The earlier key is often revoked by then, and a
 * revoked key can't say whose it was, so the answer comes from here.
 *
 * Another account's key and a hash that matches no key get the same answer
 * (left out), so this says nothing about anyone else. A key belongs to the
 * seat it was made for (minted_seat_id, migration 0066), so a removed Team
 * member's keys, whose seat_id the removal blanked, belong to nobody: not to
 * the owner, whose account their captures were never made in.
 */
export async function getOwnedKeyHashes(
  db: D1Database,
  organizationId: string,
  seatId: string | null,
  keyHashes: string[],
): Promise<string[]> {
  if (keyHashes.length === 0) return [];
  if (keyHashes.length > MAX_OWNED_KEY_HASHES) {
    throw new Error(`getOwnedKeyHashes takes at most ${MAX_OWNED_KEY_HASHES} hashes`);
  }
  const placeholders = keyHashes.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT key_hash FROM api_keys
       WHERE key_hash IN (${placeholders})
         AND organization_id = ?
         AND COALESCE(seat_id, minted_seat_id) IS ?`
    )
    .bind(...keyHashes, organizationId, seatId)
    .all<{ key_hash: string }>();
  return results.map((r) => r.key_hash);
}
