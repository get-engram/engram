export function insertSeat(
  db: D1Database,
  id: string,
  organizationId: string,
  email: string,
  role: string = "member"
) {
  return db
    .prepare(
      "INSERT INTO seats (id, organization_id, email, role) VALUES (?, ?, ?, ?)"
    )
    .bind(id, organizationId, email, role)
    .run();
}

export function getSeatsByOrg(db: D1Database, organizationId: string) {
  return db
    .prepare("SELECT * FROM seats WHERE organization_id = ? ORDER BY invited_at")
    .bind(organizationId)
    .all();
}

export function getSeatByEmail(db: D1Database, organizationId: string, email: string) {
  return db
    .prepare("SELECT * FROM seats WHERE organization_id = ? AND email = ?")
    .bind(organizationId, email)
    .first();
}

export function getSeatCount(db: D1Database, organizationId: string) {
  return db
    .prepare("SELECT COUNT(*) as count FROM seats WHERE organization_id = ?")
    .bind(organizationId)
    .first<{ count: number }>();
}

/**
 * Removing a seat, as statements for one db.batch: revoke its keys, then
 * delete it, in one transaction, so no key can be made for the seat between
 * the two (engram#898). Both are scoped to the organization, so another
 * tenant's seat id changes nothing. The delete also revokes the seat's keys
 * by trigger (migration 0066); the explicit revoke keeps that true even if
 * the trigger were ever dropped.
 *
 * Every statement on seats here names the seat by id and checks its
 * organization with a unary +: the primary key decides the plan, never
 * idx_seats_org, which can look as selective under some statistics and then
 * reads every seat of a big team.
 *
 * Judge the DELETE's result with rowsChanged: nothing changed means there
 * was no such seat in this organization.
 */
export function removeSeatStatements(
  db: D1Database,
  seatId: string,
  organizationId: string,
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db
      .prepare(
        `UPDATE api_keys SET revoked_at = datetime('now')
          WHERE seat_id = ?1 AND revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM seats WHERE id = ?1 AND +organization_id = ?2)`
      )
      .bind(seatId, organizationId),
    db.prepare("DELETE FROM seats WHERE id = ? AND +organization_id = ?").bind(seatId, organizationId),
  ];
}

/**
 * Accepting an invite, as statements for one db.batch (engram#898). The
 * member's key is inserted from the seat row, and only while the invite is
 * still open under this exact token, not past its 14 days, and in an
 * organization that has not been deleted. The seat is
 * marked accepted only if that key now exists. So two accepts of one link
 * mint one key, and an accept racing a cancel, a re-send or expiry mints
 * none: without a seat there is no key.
 *
 * The invite's email is not rewritten, and the token hash is kept: single
 * use comes from the accepted_at compare-and-set, and a kept hash lets the
 * link answer "already used" instead of "not valid".
 *
 * Success is rowsChanged on both results.
 */
export function acceptInviteStatements(
  db: D1Database,
  invite: {
    seatId: string;
    organizationId: string;
    tokenHash: string;
    keyId: string;
    keyHash: string;
    keyPrefix: string;
    keyName: string;
    scopes: string;
  },
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db
      .prepare(
        `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id, minted_seat_id)
         SELECT ?, s.organization_id, ?, ?, ?, ?, s.id, s.id
           FROM seats s
          WHERE s.id = ? AND +s.organization_id = ?
            AND s.accepted_at IS NULL AND s.invite_token_hash = ?
            AND s.invited_at >= datetime('now', '-14 days')
            AND EXISTS (SELECT 1 FROM organizations o WHERE o.id = s.organization_id AND o.deleted_at IS NULL)`
      )
      .bind(
        invite.keyId,
        invite.keyHash,
        invite.keyPrefix,
        invite.keyName,
        invite.scopes,
        invite.seatId,
        invite.organizationId,
        invite.tokenHash,
      ),
    db
      .prepare(
        `UPDATE seats SET accepted_at = datetime('now')
          WHERE id = ? AND +organization_id = ?
            AND accepted_at IS NULL AND invite_token_hash = ?
            AND EXISTS (SELECT 1 FROM api_keys WHERE id = ? AND seat_id = seats.id)`
      )
      .bind(invite.seatId, invite.organizationId, invite.tokenHash, invite.keyId),
  ];
}

/**
 * Re-sending an invite: a new token hash, only while the seat is still
 * pending in this organization. An accept that lands between the caller's
 * read and this write leaves the accepted seat as it is.
 */
export function resendInviteStatement(
  db: D1Database,
  seatId: string,
  organizationId: string,
  tokenHash: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE seats SET invite_token_hash = ?, invited_at = datetime('now')
        WHERE id = ? AND +organization_id = ? AND accepted_at IS NULL`
    )
    .bind(tokenHash, seatId, organizationId);
}
