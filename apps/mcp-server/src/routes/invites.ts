import { Hono } from "hono";
import { generateId, generateApiKeyRaw, hashApiKey } from "@getengram/shared";
import { acceptInviteStatements, getOrganizationById, rowsChanged } from "@getengram/db";
import { verifySupabaseJwt } from "../utils/jwt.js";
import { audit } from "../services/audit.js";
import type { Env } from "../types.js";

type HonoEnv = { Bindings: Env };

const INVITE_TTL_DAYS = 14;

/**
 * Team invite acceptance (engram#263). Public routes keyed by an
 * unguessable invite token (only its hash is stored, like API keys):
 *
 *   GET  /invites/:token  — preview (org name, invited email, state)
 *   POST /invites/accept  — accept; auth = the invitee's Supabase JWT
 *                           (same verification as /signup), body {token}
 *
 * Accepting marks the seat, mints a seat-bound API key on the team org,
 * and returns it so engram-web can point the user's profile at the team.
 */
export const invites = new Hono<HonoEnv>();

interface SeatRow {
  id: string;
  organization_id: string;
  email: string;
  role: string;
  invited_at: string;
  accepted_at: string | null;
}

async function findSeatByToken(db: D1Database, token: string): Promise<SeatRow | null> {
  const hash = await hashApiKey(token);
  return db
    .prepare("SELECT * FROM seats WHERE invite_token_hash = ?")
    .bind(hash)
    .first<SeatRow>();
}

function isExpired(seat: SeatRow): boolean {
  const invited = new Date(seat.invited_at + "Z").getTime();
  return Date.now() - invited > INVITE_TTL_DAYS * 24 * 60 * 60 * 1000;
}

invites.get("/:token", async (c) => {
  const seat = await findSeatByToken(c.env.DB, c.req.param("token"));
  if (!seat) return c.json({ error: "invite_not_found" }, 404);
  // A used link keeps resolving, so the invite page can say it was used
  // (engram#898). It may since have been forwarded or left in a chat, so it
  // says only that: not the team, the address or the role.
  if (seat.accepted_at) return c.json({ accepted: true, expired: false });

  const org = (await getOrganizationById(c.env.DB, seat.organization_id)) as
    | { name: string; tier: string }
    | null;

  return c.json({
    org_name: org?.name ?? "an Engram team",
    email: seat.email,
    role: seat.role,
    accepted: !!seat.accepted_at,
    expired: isExpired(seat),
  });
});

invites.post("/accept", async (c) => {
  const jwtSecret = c.env.SUPABASE_JWT_SECRET;
  if (!jwtSecret) {
    return c.json({ error: "server_misconfigured" }, 500);
  }

  const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return c.json({ error: "unauthorized" }, 401);

  let claims;
  try {
    claims = await verifySupabaseJwt(token, jwtSecret, c.env.SUPABASE_URL);
  } catch {
    return c.json({ error: "unauthorized" }, 401);
  }
  const email = claims.email;
  if (!email) return c.json({ error: "invalid_token" }, 400);

  const body = await c.req.json<{ token?: string }>().catch(() => ({}) as { token?: string });
  if (!body.token) return c.json({ error: "missing_invite_token" }, 400);

  const seat = await findSeatByToken(c.env.DB, body.token);
  if (!seat) return c.json({ error: "invite_not_found" }, 404);
  if (seat.accepted_at) return c.json({ error: "already_accepted" }, 409);
  if (isExpired(seat)) return c.json({ error: "invite_expired" }, 410);

  // The invite is addressed to a PERSON, not to whoever holds the link.
  //
  // This used to accept any signed-in account and then overwrite the seat's
  // email with theirs — so a forwarded invite, a link pasted in Slack, or a
  // leaked URL handed the sender's teammate a full-scope key
  // (read,write,search,delete) on the org's shared memory. The audit entry
  // below has always recorded `email` and `invited_email` as separate
  // fields, which is to say the code knew they could differ and never
  // compared them.
  //
  // Strict match, case- and whitespace-insensitive. There is no legacy data
  // to grandfather: the seats table was empty fleet-wide until the unique
  // index blocking second members was lifted (engram-web#251).
  const invited = (seat.email ?? "").trim().toLowerCase();
  const accepting = email.trim().toLowerCase();
  if (!invited || invited !== accepting) {
    await audit(
      c.env.DB,
      seat.organization_id,
      null,
      "seat.accept_rejected",
      "seat",
      seat.id,
      { invited_email: seat.email ?? null, attempted_by: email },
    );
    return c.json(
      {
        error: "wrong_account",
        message:
          "This invite was sent to a different email address. Sign in with the address it was sent to, or ask for a new invite.",
      },
      403,
    );
  }

  const org = (await getOrganizationById(c.env.DB, seat.organization_id)) as
    | { id: string; name: string; tier: string; deleted_at: string | null }
    | null;
  if (!org || org.deleted_at) return c.json({ error: "organization_gone" }, 410);

  // Accept and mint the member's key in one transaction (engram#898), and
  // only while the invite is still open under this exact token and inside
  // its 14 days. As separate writes, an owner cancelling the invite at the
  // same moment could leave a key whose seat the delete then blanked, which
  // reads as the owner's, and two accepts of one link could both mint. The
  // key is inserted from the seat row with the seat bound (engram#441), so it
  // is never an owner-level credential. The invite's email is left as it was
  // invited: the match above ignores case. The token hash is kept, so the
  // used link answers "already used" rather than "not valid".
  const tokenHash = await hashApiKey(body.token);
  const { raw, prefix } = generateApiKeyRaw();
  const keyId = generateId("key");
  const statements = acceptInviteStatements(c.env.DB, {
    seatId: seat.id,
    organizationId: seat.organization_id,
    tokenHash,
    keyId,
    keyHash: await hashApiKey(raw),
    keyPrefix: prefix,
    keyName: `Seat — ${email}`,
    scopes: "read,write,search,delete",
  });
  let accepted: boolean;
  try {
    const [minted, marked] = await c.env.DB.batch(statements);
    accepted = rowsChanged(minted) && rowsChanged(marked);
  } catch (err) {
    // The batch can commit and still lose its reply. If the key is there, the
    // invite was accepted and the key held here is the member's.
    const landed = await c.env.DB.prepare("SELECT 1 AS ok FROM api_keys WHERE id = ? AND seat_id = ?")
      .bind(keyId, seat.id)
      .first();
    if (!landed) throw err;
    accepted = true;
  }
  if (!accepted) {
    // Accepted, re-sent, cancelled or expired since it was read above, or the
    // organization was deleted: answer as a fresh read would, so the invite
    // page shows the right words.
    const now = await c.env.DB.prepare(
      "SELECT accepted_at, invited_at, invite_token_hash FROM seats WHERE id = ? AND +organization_id = ?",
    )
      .bind(seat.id, seat.organization_id)
      .first<{ accepted_at: string | null; invited_at: string; invite_token_hash: string | null }>();
    if (now?.accepted_at) return c.json({ error: "already_accepted" }, 409);
    const orgNow = (await getOrganizationById(c.env.DB, seat.organization_id)) as { deleted_at?: string | null } | null;
    if (!orgNow || orgNow.deleted_at) return c.json({ error: "organization_gone" }, 410);
    if (now && now.invite_token_hash === tokenHash && isExpired({ ...seat, ...now })) {
      return c.json({ error: "invite_expired" }, 410);
    }
    return c.json({ error: "invite_not_found" }, 404);
  }

  await audit(c.env.DB, seat.organization_id, keyId, "seat.accepted", "seat", seat.id, {
    email,
    invited_email: seat.email,
  });

  return c.json({
    organization_id: seat.organization_id,
    org_name: org.name,
    tier: org.tier,
    api_key: raw,
    seat_id: seat.id,
    role: seat.role,
  });
});
