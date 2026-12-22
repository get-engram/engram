import { Hono } from "hono";
import { generateId, generateApiKeyRaw, hashApiKey, TIER_LIMITS } from "@getengram/shared";
import { getApiKeysByOrg, getApiKeyById, getApiKeyCount, revokeApiKey, mintApiKeyStatement, rowsChanged } from "@getengram/db";
import { ALL_SCOPES, hasScope, mintableScopes } from "../mcp/scopes.js";
import { isExternalOAuthClient, isSeatMember } from "../mcp/auth-kind.js";
import { audit } from "../services/audit.js";
import { keyName } from "../services/key-name.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

const keys = new Hono<HonoEnv>();

// List API keys (prefix only, never full key). A Team member sees only the
// keys bound to their own seat (engram#441) — the owner's and other members'
// credentials are not theirs to enumerate.
keys.get("/", async (c) => {
  const auth = c.get("auth");
  const result = await getApiKeysByOrg(c.env.DB, auth.organizationId, {
    seatId: isSeatMember(auth) ? auth.seatId : null,
  });
  return c.json({ keys: result.results });
});

// Create a new API key
keys.post("/", async (c) => {
  const auth = c.get("auth");

  // Minting a credential is a first-party, write-level act (engram#475
  // audit). Before this gate ANY authenticated principal could mint a
  // permanent full-scope key: a read-only key, or a ChatGPT connector the
  // user had granted read-only consent to — which made every scope narrowing
  // elsewhere in the system decorative.
  if (isExternalOAuthClient(auth)) {
    return c.json(
      {
        error: "forbidden",
        message:
          "API keys are managed from the Engram dashboard or CLI, not from a connected app.",
      },
      403,
    );
  }
  if (!hasScope(auth, "write")) return c.json({ error: "insufficient_scope", message: "This action requires the 'write' scope." }, 403);

  const body = await c.req
    .json<{ name?: unknown; scopes?: unknown }>()
    .catch(() => ({}) as { name?: unknown; scopes?: unknown });

  // Bounded and printable, or refused before anything is written (key-name.ts).
  const name = keyName(body?.name);
  if (name === null) {
    return c.json({ error: "invalid_name", message: "A key's name must be a string." }, 400);
  }

  // A key never carries more than the principal minting it; omitted means
  // "what I have", not ALL_SCOPES.
  const narrowed = mintableScopes(auth.scopes ?? ALL_SCOPES, body.scopes);
  if (!Array.isArray(narrowed)) {
    return c.json({ error: "invalid_scopes", message: narrowed.error }, 400);
  }
  const scopes = narrowed;

  // Check key limit
  const limits = TIER_LIMITS[auth.tier];
  if (limits.api_keys !== -1) {
    const count = await getApiKeyCount(c.env.DB, auth.organizationId);
    if ((count?.count ?? 0) >= limits.api_keys) {
      return c.json({
        error: "api_key_limit_exceeded",
        message: `Your ${auth.tier} plan allows ${limits.api_keys} API key(s). Upgrade at https://getengram.app/pricing`,
        limit: limits.api_keys,
      }, 403);
    }
  }

  const id = generateId("key");
  const { raw, prefix } = generateApiKeyRaw();
  const keyHash = await hashApiKey(raw);

  // A key inherits the minter's seat (engram#441). Before this, a Team
  // member's seat key minted a NULL-seat key — which authenticates as the
  // organization owner — so any member could escalate to owner in one call.
  //
  // The new key is made from the caller's own key row, so nothing is minted
  // if that key was revoked, or its seat removed, after it authenticated
  // this request (engram#898). Answer as the next request with it will be.
  const seatId = isSeatMember(auth) ? auth.seatId : null;
  const minted = await mintApiKeyStatement(c.env.DB, {
    callerKeyId: auth.apiKeyId,
    organizationId: auth.organizationId,
    seatId,
    id,
    keyHash,
    keyPrefix: prefix,
    name,
    scopes: scopes.join(","),
  }).run();
  if (!rowsChanged(minted)) return c.json({ error: "Invalid API key" }, 401);
  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "key.create", "api_key", id, {
    name,
    scopes,
    prefix,
    seat_id: seatId,
  });

  // Return the raw key ONCE — it can never be retrieved again
  return c.json({ id, key: raw, prefix, name, scopes }, 201);
});

// Revoke an API key
keys.delete("/:id", async (c) => {
  const auth = c.get("auth");
  const keyId = c.req.param("id");

  // Same gate as minting: revocation is a write, and not a connector's call.
  // (A proper owner/member distinction is RBAC work tracked separately; this
  // closes the read-only-principal case and makes the act visible.)
  if (isExternalOAuthClient(auth)) {
    return c.json({ error: "forbidden", message: "API keys are managed from the dashboard or CLI." }, 403);
  }
  if (!hasScope(auth, "write")) return c.json({ error: "insufficient_scope", message: "This action requires the 'write' scope." }, 403);

  // Don't allow revoking the key being used for this request
  if (keyId === auth.apiKeyId) {
    return c.json({ error: "Cannot revoke the API key currently in use" }, 400);
  }

  // A Team member may revoke only keys bound to their own seat (engram#441).
  // Unknown ids get the same 403 as someone else's key, so a member cannot
  // probe which key ids exist in the org.
  if (isSeatMember(auth)) {
    const row = await getApiKeyById(c.env.DB, keyId, auth.organizationId);
    if (!row || row.seat_id !== auth.seatId) {
      return c.json(
        { error: "forbidden", message: "Only the organization owner can revoke other members' keys." },
        403,
      );
    }
  }

  await revokeApiKey(c.env.DB, keyId, auth.organizationId);
  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "key.revoke", "api_key", keyId);
  return c.json({ revoked: true });
});

export { keys };
