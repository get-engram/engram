import type { Context, Next } from "hono";
import { requestCountry } from "../utils/geo.js";
import { hashApiKey } from "@getengram/shared";
import {
  getApiKeyWithOrg,
  touchOrganizationCountry,
  updateApiKeyLastUsed,
  getAccessTokenWithOrg,
  markPairUsed,
} from "@getengram/db";
import { originOf, wwwAuthenticate } from "../oauth/metadata.js";
import { ALL_SCOPES, parseScopes, oauthScopeToInternal } from "../mcp/scopes.js";
import type { Env, AuthContext } from "../types.js";

/** Constant-time string compare, so the admin-secret check doesn't leak the
 *  secret's length or a matching prefix through response-timing. Compares a
 *  fixed number of bytes regardless of where (or whether) they differ. */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  // Fold length into the result rather than early-returning on it.
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function authMiddleware(
  c: Context<{ Bindings: Env; Variables: { auth: AuthContext } }>,
  next: Next
) {
  // Per RFC 9728, a 401 from a protected resource advertises where to discover
  // the authorization server so OAuth clients can start the flow.
  const challenge = () => {
    c.header("WWW-Authenticate", wwwAuthenticate(originOf(c.req.url)));
  };

  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    challenge();
    return c.json({ error: "Missing or invalid Authorization header" }, 401);
  }

  const token = authHeader.slice(7);

  // Admin access via ADMIN_SECRET — cross-org visibility for the business owner.
  const adminSecret = (c.env as Env & { ADMIN_SECRET?: string }).ADMIN_SECRET;
  if (adminSecret && timingSafeEqual(token, adminSecret)) {
    c.set("auth", {
      organizationId: "admin",
      apiKeyId: "admin",
      tier: "enterprise" as AuthContext["tier"],
      scopes: [...ALL_SCOPES],
      isAdmin: true,
    });
    await next();
    return;
  }

  // OAuth 2.1 access token (issued via /oauth/token).
  if (token.startsWith("engram_at_")) {
    const tokenHash = await hashApiKey(token);
    const row = await getAccessTokenWithOrg(c.env.DB, tokenHash);
    if (!row) {
      challenge();
      return c.json({ error: "Invalid or expired access token" }, 401);
    }
    // Once per pair: the app has it, so the refresh token it replaced no
    // longer stands in for it (renewReplacedToken). If the note can't be
    // written now, the next request writes it.
    if (row.refresh_hash && row.pair_used === 0) {
      await markPairUsed(c.env.DB, row.refresh_hash).catch((err: unknown) => {
        console.error(`[auth] could not note a token pair as used: ${err instanceof Error ? err.message : err}`);
      });
    }
    c.set("auth", {
      organizationId: row.organization_id,
      apiKeyId: `oauth:${row.client_id}`,
      tier: (row.tier ?? "free") as AuthContext["tier"],
      // Grant only what the user consented to (engram:read / engram:write),
      // mapped to internal scopes — and NEVER delete, which is not in the
      // OAuth vocabulary. Previously every OAuth token got the full set, so a
      // read-only consent could write and delete.
      scopes: oauthScopeToInternal(row.scope),
    });
    await next();
    return;
  }

  // Long-lived API key (engram_sk_live_*).
  if (!token.startsWith("engram_sk_live_")) {
    challenge();
    return c.json({ error: "Invalid API key format" }, 401);
  }

  const keyHash = await hashApiKey(token);
  const row = await getApiKeyWithOrg(c.env.DB, keyHash);

  if (!row) {
    // Do NOT write an audit_log row here. It is not attributable to any org
    // (there is no valid key), and a spray of invalid keys would otherwise
    // write one D1 row per request into the shared audit_log — unbounded
    // growth and a cheap amplification against the shared database. A console
    // line is enough to spot a spray in the logs without a durable write.
    console.warn("[auth] invalid api key rejected");
    challenge();
    return c.json({ error: "Invalid API key" }, 401);
  }

  c.set("auth", {
    organizationId: row.organization_id,
    apiKeyId: row.key_id,
    tier: (row.tier ?? "free") as AuthContext["tier"],
    scopes: parseScopes(row.scopes),
    seatId: row.seat_id ?? null,
  });

  // Update last_used_at non-blocking
  c.executionCtx.waitUntil(updateApiKeyLastUsed(c.env.DB, row.key_id));

  // Backfill the org's country on first sight. Writes only where country IS
  // NULL, so this is a no-op for everyone already stamped and costs one cheap
  // indexed UPDATE once per account. It is how accounts created before the
  // column existed acquire one — there is no way to derive it retroactively.
  const country = requestCountry(c.req.raw);
  if (country) {
    c.executionCtx.waitUntil(
      touchOrganizationCountry(c.env.DB, row.organization_id, country).catch(() => {}),
    );
  }

  await next();
}
