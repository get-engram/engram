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
 * The pair takes its client, organization and scope from the row it replaces.
 * A batch is one transaction, so `usable` reads the same in all three
 * statements, and of two requests that come together only one can win where
 * `usable` allows one.
 */
async function storePair(
  db: D1Database,
  from: { table: string; column: string; hash: string; usable: string },
  pair: NewTokenPair,
  use: (where: string) => D1PreparedStatement,
): Promise<boolean> {
  const where = `WHERE ${from.column} = ? AND ${from.usable}`;
  const insert = (table: string, hash: string, expiresAt: string) =>
    db
      .prepare(
        `INSERT INTO ${table} (token_hash, client_id, organization_id, scope, expires_at)
         SELECT ?, client_id, organization_id, scope, ? FROM ${from.table} ${where}`,
      )
      .bind(hash, expiresAt, from.hash);
  try {
    const results = await db.batch([
      insert("oauth_access_tokens", pair.accessHash, pair.accessExpiresAt),
      insert("oauth_refresh_tokens", pair.refreshHash, pair.refreshExpiresAt),
      use(where),
    ]);
    return results[2].meta.changes === 1;
  } catch (err) {
    // The batch may have been applied and only the answer lost. The new
    // token's own row tells: no one else has ever seen its hash.
    if (await getRefreshToken(db, pair.refreshHash)) return true;
    throw err;
  }
}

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
    },
    pair,
    (where) =>
      db
        .prepare(`UPDATE oauth_authorization_codes SET consumed_at = datetime('now') ${where}`)
        .bind(codeHash),
  );
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------

/**
 * Single-query auth lookup mirroring getApiKeyWithOrg: joins access token →
 * organization to return org ID and tier in one round trip, only if unexpired.
 */
export function getAccessTokenWithOrg(db: D1Database, tokenHash: string) {
  return db
    .prepare(
      `SELECT t.token_hash, t.client_id, t.organization_id, t.scope, o.tier
       FROM oauth_access_tokens t
       JOIN organizations o ON o.id = t.organization_id
       WHERE t.token_hash = ? AND t.expires_at > datetime('now')`,
    )
    .bind(tokenHash)
    .first<{
      token_hash: string;
      client_id: string;
      organization_id: string;
      scope: string;
      tier: string;
    }>();
}

/**
 * Cut off all of an org's OAuth access immediately. Access tokens have no
 * revoked_at column and are gated only by expires_at, so they're DELETEd;
 * refresh tokens are marked revoked so they can't mint new access tokens.
 * Used on the admin/compliance deletion paths (see revokeApiKeysByOrg).
 */
export function clearOAuthTokensByOrg(db: D1Database, organizationId: string) {
  return db.batch([
    db
      .prepare("DELETE FROM oauth_access_tokens WHERE organization_id = ?")
      .bind(organizationId),
    db
      .prepare(
        "UPDATE oauth_refresh_tokens SET revoked_at = datetime('now') WHERE organization_id = ? AND revoked_at IS NULL",
      )
      .bind(organizationId),
  ]);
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
    },
    pair,
    (where) =>
      db
        .prepare(
          `UPDATE oauth_refresh_tokens SET rotated_to = ?, revoked_at = datetime('now') ${where}`,
        )
        .bind(pair.refreshHash, tokenHash),
  );
}

/**
 * Spend the one-time reuse grace of an already-rotated refresh token on a new
 * pair. Exactly one presentation of a rotated token can; every later one is
 * reuse (engram#446).
 */
export function redeemRefreshGrace(db: D1Database, tokenHash: string, pair: NewTokenPair) {
  return storePair(
    db,
    {
      table: "oauth_refresh_tokens",
      column: "token_hash",
      hash: tokenHash,
      usable: "rotated_to IS NOT NULL AND grace_used_at IS NULL",
    },
    pair,
    (where) =>
      db
        .prepare(`UPDATE oauth_refresh_tokens SET grace_used_at = datetime('now') ${where}`)
        .bind(tokenHash),
  );
}

// Refresh-token reuse detection used to call a refresh-only revoke here
// (revokeRefreshTokenChain). It left the access tokens the thief had already
// minted alive until they expired, so "detected" did not mean "stopped"
// (engram#442). The token endpoint now uses revokeOAuthConnection below,
// which also deletes the access tokens.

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
 * Revoke an org's connection to a client: delete its access tokens and revoke
 * its refresh tokens. The app must re-run the OAuth flow to reconnect.
 */
export function revokeOAuthConnection(
  db: D1Database,
  organizationId: string,
  clientId: string,
) {
  return db.batch([
    db
      .prepare(
        "DELETE FROM oauth_access_tokens WHERE organization_id = ? AND client_id = ?",
      )
      .bind(organizationId, clientId),
    db
      .prepare(
        "UPDATE oauth_refresh_tokens SET revoked_at = datetime('now') WHERE organization_id = ? AND client_id = ? AND revoked_at IS NULL",
      )
      .bind(organizationId, clientId),
  ]);
}
