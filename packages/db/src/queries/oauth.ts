// OAuth 2.1 storage queries. Tokens/secrets are passed in already hashed
// (SHA-256) by the caller — this layer never sees plaintext.

// ---------------------------------------------------------------------------
// Clients (Dynamic Client Registration, RFC 7591)
// ---------------------------------------------------------------------------

export function insertOAuthClient(
  db: D1Database,
  id: string,
  clientSecretHash: string | null,
  clientName: string | null,
  redirectUris: string[],
  grantTypes: string[],
  tokenEndpointAuthMethod: string,
) {
  return db
    .prepare(
      `INSERT INTO oauth_clients
         (id, client_secret_hash, client_name, redirect_uris, grant_types, token_endpoint_auth_method)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      clientSecretHash,
      clientName,
      JSON.stringify(redirectUris),
      JSON.stringify(grantTypes),
      tokenEndpointAuthMethod,
    )
    .run();
}

export function getOAuthClient(db: D1Database, clientId: string) {
  return db
    .prepare("SELECT * FROM oauth_clients WHERE id = ?")
    .bind(clientId)
    .first<{
      id: string;
      client_secret_hash: string | null;
      client_name: string | null;
      redirect_uris: string;
      grant_types: string;
      token_endpoint_auth_method: string;
      created_at: string;
    }>();
}

// ---------------------------------------------------------------------------
// Authorization codes (single-use, PKCE-bound)
// ---------------------------------------------------------------------------

export function insertAuthorizationCode(
  db: D1Database,
  codeHash: string,
  clientId: string,
  organizationId: string,
  redirectUri: string,
  codeChallenge: string,
  codeChallengeMethod: string,
  scope: string,
  expiresAt: string,
) {
  return db
    .prepare(
      `INSERT INTO oauth_authorization_codes
         (code_hash, client_id, organization_id, redirect_uri, code_challenge, code_challenge_method, scope, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      codeHash,
      clientId,
      organizationId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      scope,
      expiresAt,
    )
    .run();
}

export function getAuthorizationCode(db: D1Database, codeHash: string) {
  return db
    .prepare(
      `SELECT * FROM oauth_authorization_codes
       WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > datetime('now')`,
    )
    .bind(codeHash)
    .first<{
      code_hash: string;
      client_id: string;
      organization_id: string;
      redirect_uri: string;
      code_challenge: string;
      code_challenge_method: string;
      scope: string;
      expires_at: string;
    }>();
}

/**
 * A new access token and refresh token, about to be stored. Only their
 * hashes are kept.
 */
export interface NewTokenPair {
  accessHash: string;
  accessExpiresAt: string;
  refreshHash: string;
  refreshExpiresAt: string;
}

/**
 * Store a new pair and use up what it was given for (an authorization code or
 * an older refresh token), all or nothing. Returns whether the pair was
 * stored: not when `usable` no longer held for that row.
 *
 * These used to be three writes, one after the other. When a later one failed,
 * the app was left with nothing that worked: its old token was used up and
 * the new one was never stored. Its next try looked like a stolen token being
 * replayed, so the whole connection was revoked and the person had to connect
 * again by hand.
 *
 * The pair takes its client, organization and scope from the row it replaces,
 * and its connection from `connection`. A batch is one transaction, so
 * `usable` reads the same in every statement, and of two requests that come
 * together only one can win where `usable` allows one. The first statement
 * `use` returns is the one that decides.
 */
async function storePair(
  db: D1Database,
  from: { table: string; column: string; hash: string; usable: string; connection: string },
  pair: NewTokenPair,
  use: (where: string) => D1PreparedStatement[],
): Promise<boolean> {
  const where = `WHERE ${from.column} = ? AND ${from.usable}`;
  try {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO oauth_access_tokens (token_hash, refresh_hash, client_id, organization_id, scope, expires_at)
           SELECT ?, ?, client_id, organization_id, scope, ? FROM ${from.table} ${where}`,
        )
        .bind(pair.accessHash, pair.refreshHash, pair.accessExpiresAt, from.hash),
      db
        .prepare(
          `INSERT INTO oauth_refresh_tokens (token_hash, client_id, organization_id, scope, expires_at, used, connection_id)
           SELECT ?, client_id, organization_id, scope, ?, 0, ${from.connection} FROM ${from.table} ${where}`,
        )
        .bind(pair.refreshHash, pair.refreshExpiresAt, from.hash),
      ...use(where),
    ]);
    return results[2].meta.changes === 1;
  } catch (err) {
    // The batch may have been applied and only the answer lost. The new
    // token's own row tells: no one else has ever seen its hash.
    if (await getRefreshToken(db, pair.refreshHash)) return true;
    throw err;
  }
}

/** A connection is named after its first refresh token, by that token's hash. */
const CONNECTION = "COALESCE(connection_id, token_hash)";

/**
 * Exchange an authorization code for its first pair. The code works once: of
 * two concurrent exchanges that both read it as unused, one gets a pair
 * (engram#453).
 */
export function exchangeAuthorizationCode(db: D1Database, codeHash: string, pair: NewTokenPair) {
  return storePair(
    db,
    {
      table: "oauth_authorization_codes",
      column: "code_hash",
      hash: codeHash,
      usable: "consumed_at IS NULL",
      // A new connection. It gets its name when its first token is renewed.
      connection: "NULL",
    },
    pair,
    (where) => [
      db
        .prepare(`UPDATE oauth_authorization_codes SET consumed_at = datetime('now') ${where}`)
        .bind(codeHash),
    ],
  );
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------

/**
 * Single-query auth lookup mirroring getApiKeyWithOrg: joins access token →
 * organization to return org ID and tier in one round trip, only if unexpired.
 * `pair_used` is 0 the first time the app presents this token: see
 * markPairUsed.
 */
export function getAccessTokenWithOrg(db: D1Database, tokenHash: string) {
  return db
    .prepare(
      `SELECT t.token_hash, t.client_id, t.organization_id, t.scope, o.tier,
              t.refresh_hash, r.used AS pair_used
       FROM oauth_access_tokens t
       JOIN organizations o ON o.id = t.organization_id
       LEFT JOIN oauth_refresh_tokens r ON r.token_hash = t.refresh_hash
       WHERE t.token_hash = ? AND t.expires_at > datetime('now')`,
    )
    .bind(tokenHash)
    .first<{
      token_hash: string;
      client_id: string;
      organization_id: string;
      scope: string;
      tier: string;
      refresh_hash: string | null;
      pair_used: number | null;
    }>();
}

/**
 * Note that the app has the pair this refresh token came in. Until then, the
 * token before it still counts as the app's current one (renewReplacedToken).
 */
export function markPairUsed(db: D1Database, refreshHash: string) {
  return db
    .prepare("UPDATE oauth_refresh_tokens SET used = 1 WHERE token_hash = ? AND used = 0")
    .bind(refreshHash)
    .run();
}

/**
 * The statements that end every connection an org has, or every one it has to
 * `clientId`. Run them as one batch.
 *
 * Access tokens have no revoked_at column and are gated only by expires_at, so
 * they're DELETEd. Refresh tokens are marked revoked and lose the link to what
 * replaced them, which is how a token whose connection has ended is told from
 * one that was replaced: it is refused, always. A code the app has not
 * exchanged yet goes too, or it would open a new connection a moment later.
 */
export function endConnectionsStatements(
  db: D1Database,
  organizationId: string,
  clientId?: string,
): D1PreparedStatement[] {
  const whose = clientId === undefined ? "organization_id = ?" : "organization_id = ? AND client_id = ?";
  const ids = clientId === undefined ? [organizationId] : [organizationId, clientId];
  return [
    `DELETE FROM oauth_authorization_codes WHERE ${whose} AND expires_at > datetime('now')`,
    `DELETE FROM oauth_access_tokens WHERE ${whose}`,
    `UPDATE oauth_refresh_tokens
     SET revoked_at = COALESCE(revoked_at, datetime('now')), rotated_to = NULL
     WHERE ${whose} AND (revoked_at IS NULL OR rotated_to IS NOT NULL)`,
  ].map((sql) => db.prepare(sql).bind(...ids));
}

/**
 * Cut off all of an org's OAuth access immediately. Used on the
 * admin/compliance deletion paths (see revokeApiKeysByOrg).
 */
export function clearOAuthTokensByOrg(db: D1Database, organizationId: string) {
  return db.batch(endConnectionsStatements(db, organizationId));
}

// ---------------------------------------------------------------------------
// Refresh tokens (rotated on use)
// ---------------------------------------------------------------------------

export function getRefreshToken(db: D1Database, tokenHash: string) {
  return db
    .prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?")
    .bind(tokenHash)
    .first<{
      token_hash: string;
      client_id: string;
      organization_id: string;
      scope: string;
      expires_at: string;
      rotated_to: string | null;
      revoked_at: string | null;
      grace_used_at: string | null;
      connection_id: string | null;
      used: number | null;
    }>();
}

/**
 * Replace a refresh token with a new pair. Two refreshes that arrive together
 * with the same token each get one, as a client with several processes sends
 * them. Not when the token was revoked without being replaced: an app
 * disconnected while it was refreshing stays disconnected.
 */
export function rotateRefreshToken(db: D1Database, tokenHash: string, pair: NewTokenPair) {
  return storePair(
    db,
    {
      table: "oauth_refresh_tokens",
      column: "token_hash",
      hash: tokenHash,
      usable: "(revoked_at IS NULL OR rotated_to IS NOT NULL)",
      connection: CONNECTION,
    },
    pair,
    (where) => [
      db
        .prepare(
          `UPDATE oauth_refresh_tokens
           SET rotated_to = ?, revoked_at = datetime('now'), used = 1, connection_id = ${CONNECTION}
           ${where}`,
        )
        .bind(pair.refreshHash, tokenHash),
    ],
  );
}

/**
 * A refresh token is presented again after it was replaced. It is the app
 * when it never got the new pair, or when several of its processes share one
 * token; or somebody has a copy. It gets another pair when it is clear that
 * it's the app (engram#389, #446, #871):
 *
 * - For 10 seconds after it was replaced, every time. Processes of one client
 *   renew at the same moment, each with the token they share.
 * - Once more within the minute, for an answer lost by one process while
 *   another already uses the new pair.
 * - However late, while nobody has used anything the connection was given
 *   since. Nobody has the newer tokens, so this is still the latest one the
 *   app holds. They are replaced along with it: if one does turn up after
 *   all, it is treated like any other replaced token.
 *
 * "ended": the connection has ended, and its tokens are no use to anyone.
 * "reused": somebody already uses what replaced this token. The app and a
 * thief look the same from here, so the caller ends the connection.
 */
export async function renewReplacedToken(
  db: D1Database,
  tokenHash: string,
  pair: NewTokenPair,
): Promise<"renewed" | "ended" | "reused"> {
  const token = await getRefreshToken(db, tokenHash);
  if (!token?.rotated_to) return "ended";
  if (!token.connection_id) await nameConnection(db, tokenHash);

  const from = {
    table: "oauth_refresh_tokens",
    column: "token_hash",
    hash: tokenHash,
    connection: CONNECTION,
  };
  const recently = `rotated_to IS NOT NULL AND (
    revoked_at > datetime('now', '-10 seconds')
    OR (revoked_at > datetime('now', '-60 seconds') AND grace_used_at IS NULL))`;
  const renewedRecently = await storePair(db, { ...from, usable: recently }, pair, (where) => [
    db
      .prepare(`UPDATE oauth_refresh_tokens SET grace_used_at = datetime('now'), used = 1 ${where}`)
      .bind(tokenHash),
  ]);
  if (renewedRecently) return "renewed";

  // What rules out a lost answer: a newer token of the same connection that
  // was used, or ended. Tokens from before `used` was recorded count as used,
  // unless one was never renewed and its access token has run out: then no
  // app is at work with it. (Those have all expired by 2027-02-15.)
  const nobodyUsedWhatCameSince = `rotated_to IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM oauth_refresh_tokens AS newer
    WHERE newer.organization_id = oauth_refresh_tokens.organization_id
      AND newer.rowid > oauth_refresh_tokens.rowid
      AND newer.connection_id = oauth_refresh_tokens.connection_id
      AND (
        newer.used = 1
        OR (newer.revoked_at IS NOT NULL AND newer.rotated_to IS NULL)
        OR (newer.used IS NULL
            AND (newer.rotated_to IS NOT NULL OR newer.created_at > datetime('now', '-12 hours')))
      ))`;
  const renewedLate = await storePair(db, { ...from, usable: nobodyUsedWhatCameSince }, pair, (where) => [
    db
      .prepare(
        `UPDATE oauth_refresh_tokens
         SET rotated_to = ?, revoked_at = datetime('now'), grace_used_at = NULL, used = 1 ${where}`,
      )
      .bind(pair.refreshHash, tokenHash),
    db
      .prepare(
        `UPDATE oauth_refresh_tokens SET rotated_to = ?, revoked_at = datetime('now'), used = 0
         WHERE organization_id = (
             SELECT organization_id FROM oauth_refresh_tokens WHERE token_hash = ? AND rotated_to = ?)
           AND connection_id = (SELECT connection_id FROM oauth_refresh_tokens WHERE token_hash = ?)
           AND revoked_at IS NULL
           AND token_hash <> ?`,
      )
      .bind(pair.refreshHash, tokenHash, pair.refreshHash, tokenHash, pair.refreshHash),
  ]);
  if (renewedLate) return "renewed";

  const ended = await db
    .prepare(
      `SELECT 1 AS ended
       FROM oauth_refresh_tokens AS token
       JOIN oauth_refresh_tokens AS other
         ON other.organization_id = token.organization_id AND other.connection_id = token.connection_id
       WHERE token.token_hash = ? AND other.revoked_at IS NOT NULL AND other.rotated_to IS NULL
       LIMIT 1`,
    )
    .bind(tokenHash)
    .first();
  return ended ? "ended" : "reused";
}

/**
 * Give a replaced token from before connections were recorded the same
 * connection as everything that came after it.
 */
function nameConnection(db: D1Database, tokenHash: string) {
  return db
    .prepare(
      `WITH RECURSIVE line(hash) AS (
         SELECT ?1
         UNION
         SELECT token.rotated_to
         FROM line JOIN oauth_refresh_tokens AS token ON token.token_hash = line.hash
         WHERE token.rotated_to IS NOT NULL
       )
       UPDATE oauth_refresh_tokens
       SET connection_id = COALESCE(
         (SELECT token.connection_id
          FROM line JOIN oauth_refresh_tokens AS token ON token.token_hash = line.hash
          WHERE token.connection_id IS NOT NULL
          LIMIT 1),
         ?1)
       WHERE connection_id IS NULL AND token_hash IN (SELECT hash FROM line)`,
    )
    .bind(tokenHash)
    .run();
}

/**
 * End the one connection this token belongs to, and its access tokens with it
 * (engram#442). The person's other connections to the same app go on. Access
 * tokens from before they were linked to a connection go too: their app gets
 * new ones with its refresh token.
 */
export async function endConnectionOf(db: D1Database, tokenHash: string): Promise<void> {
  const token = await getRefreshToken(db, tokenHash);
  if (!token) return;
  const connection = token.connection_id ?? token.token_hash;
  await db.batch([
    db
      .prepare(
        `DELETE FROM oauth_access_tokens
         WHERE organization_id = ? AND client_id = ?
           AND (refresh_hash IS NULL OR refresh_hash IN (
             SELECT token_hash FROM oauth_refresh_tokens WHERE organization_id = ? AND connection_id = ?))`,
      )
      .bind(token.organization_id, token.client_id, token.organization_id, connection),
    db
      .prepare(
        `UPDATE oauth_refresh_tokens
         SET revoked_at = COALESCE(revoked_at, datetime('now')), rotated_to = NULL
         WHERE organization_id = ? AND connection_id = ?`,
      )
      .bind(token.organization_id, connection),
  ]);
}

// ---------------------------------------------------------------------------
// Connected apps (dashboard "manage access")
// ---------------------------------------------------------------------------

/**
 * List the OAuth apps an org has an active connection to. A connection is a
 * live (non-revoked, unexpired) refresh token — the durable grant that
 * outlives the access tokens. One row per client.
 */
export function getConnectedAppsByOrg(db: D1Database, organizationId: string) {
  return db
    .prepare(
      `SELECT c.id AS client_id,
              COALESCE(c.client_name, 'Application') AS client_name,
              MAX(r.created_at) AS authorized_at,
              MAX(r.expires_at) AS expires_at
       FROM oauth_refresh_tokens r
       JOIN oauth_clients c ON c.id = r.client_id
       WHERE r.organization_id = ?
         AND r.revoked_at IS NULL
         AND r.expires_at > datetime('now')
       GROUP BY c.id, c.client_name
       ORDER BY authorized_at DESC`,
    )
    .bind(organizationId)
    .all();
}

/**
 * End an org's connection to a client. The app must re-run the OAuth flow to
 * reconnect.
 */
export function revokeOAuthConnection(db: D1Database, organizationId: string, clientId: string) {
  return db.batch(endConnectionsStatements(db, organizationId, clientId));
}
