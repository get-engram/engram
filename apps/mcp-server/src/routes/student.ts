import { Hono } from "hono";
import {
  generateId,
  generateApiKeyRaw,
  hashApiKey,
  isAcademicEmail,
  emailDomain,
  plainAddress,
} from "@getengram/shared";
import { audit } from "../services/audit.js";
import { websiteBearer } from "../services/secrets.js";
import { denyExternalOAuthClient, denyUnlessFirstPartyWrite, denyUnlessOwner } from "./guards.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

/** How long a verification link stays valid. */
const TOKEN_TTL_MINUTES = 60;
/** How long a verification is good for before re-proving enrollment. */
const VERIFIED_MONTHS = 12;
/** Cap on verification emails per org per day — a cheap anti-spam guard. */
const MAX_SENDS_PER_DAY = 5;
/**
 * How long engram-web gets to send the email. Without a limit a website that
 * never answers holds this request open, and the dashboard waiting on it.
 */
export const VERIFY_SEND_TIMEOUT_MS = 15_000;

/**
 * University-address verification for education pricing (engram#471): the
 * Student plan, and Team seats at the education price.
 *
 *   POST /student/verify   {email}  — send a one-time link to a university address
 *   POST /student/confirm  {token}  — redeem it; the org's verification is live
 *   GET  /student/status            — what the dashboard renders
 *
 * The bar is deliberately "controls an institutional mailbox", not "is
 * currently enrolled". An address check cannot distinguish a student from an
 * alumnus, and we are not pretending otherwise — the owner's call is that
 * reach matters more than leakage at this price point. Enrollment is
 * re-asserted annually via student_expires_at, which is the one lever that
 * stops a discount lasting forever.
 *
 * The address is one plain address (plainAddress in @getengram/shared), the
 * grammar engram-web checks too. It is stored and mailed in that canonical
 * form, never as typed.
 */
export const student = new Hono<HonoEnv>();

const CONNECTOR_REFUSAL =
  "University verification is done from the Engram dashboard, not from a connected app.";

/** One refusal for an address that is not one plain address, whoever finds it. */
const INVALID_EMAIL = {
  error: "invalid_email",
  message: "Enter one university email address, like name@university.edu.",
} as const;

/** Nothing was sent; the attempt does not count against the daily cap. */
const SEND_FAILED = {
  error: "send_failed",
  message:
    "We couldn't send the email to that address. Check it and try again in a few minutes, " +
    "or write to hello@getengram.app.",
} as const;

/** The worker cannot ask engram-web for mail at all: no website or bearer configured. */
const EMAIL_UNAVAILABLE = {
  error: "email_unavailable",
  message:
    "Verification emails can't be sent right now. Try again later, or write to hello@getengram.app.",
} as const;

type SendOutcome = "sent" | "invalid_to" | "failed";

/**
 * Ask engram-web to mail the verification link. Only a 2xx means it was sent.
 * A 400 naming the recipient ({error: "invalid_to"}) means the website refused
 * the address itself. Any other answer, a network error, or no answer within
 * VERIFY_SEND_TIMEOUT_MS is a failure to send: the website also answers 400
 * for its own configuration faults, which are not the address's.
 */
async function sendVerifyEmail(
  env: Env,
  bearer: string,
  orgId: string,
  payload: { to: string; verify_url: string; expires_minutes: number },
): Promise<SendOutcome> {
  try {
    const res = await fetch(`${env.APP_URL}/api/email/student-verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(VERIFY_SEND_TIMEOUT_MS),
    });
    if (res.ok) return "sent";
    let refusedRecipient = false;
    if (res.status === 400) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      refusedRecipient = body?.error === "invalid_to";
    }
    console.error(`[student] verify email not sent for org ${orgId}: HTTP ${res.status}`);
    return refusedRecipient ? "invalid_to" : "failed";
  } catch (err) {
    console.error(
      `[student] verify email not sent for org ${orgId}: ${err instanceof Error ? err.message : err}`,
    );
    return "failed";
  }
}

// The org's billing status is account administration, not memory: a
// connected app neither reads nor changes it (engram#603). The public
// redemption router below is a separate Hono and is not behind this.
student.use("*", async (c, next) => {
  const denied = denyExternalOAuthClient(c, CONNECTOR_REFUSAL);
  if (denied) return denied;
  await next();
});

/**
 * Redemption is PUBLIC and lives on its own router.
 *
 * /api/* sits behind authMiddleware, but the person redeeming a student
 * verification link is a browser following an email — it has no API key.
 * Mounted under the authenticated group, POST /api/student/confirm answered
 * every real attempt with 401 "Missing or invalid Authorization header", so
 * no student could ever complete verification. Confirmed against production
 * on 2026-10-11, the day the feature shipped.
 *
 * Possession of the one-time token IS the authentication here, exactly as it
 * is for the account-claim link: the token is 32 bytes of CSPRNG, stored
 * only as a hash, single-use, and expires in an hour. index.ts mounts this
 * BEFORE authMiddleware so the handler answers first; every other
 * /api/student/* route still requires a key.
 */
export const studentPublic = new Hono<HonoEnv>();

student.post("/verify", async (c) => {
  // Verifying makes the whole org eligible for education pricing: a billing
  // change, so the owner's, with a key that can write (the #441 floor,
  // engram#603).
  const denied =
    denyUnlessOwner(c, "Only the organization owner can verify a university address.") ??
    denyUnlessFirstPartyWrite(c, CONNECTOR_REFUSAL);
  if (denied) return denied;
  const auth = c.get("auth");
  const body = await c.req.json<{ email?: unknown } | null>().catch(() => null);
  // Exactly one plain address, or nothing is stored or sent. A string such as
  // "<eve@example.com>ada@university.example.edu" used to pass as a university
  // address and was mailed whole, and the mail went to eve@example.com.
  const email = plainAddress(body?.email);
  if (!email) return c.json(INVALID_EMAIL, 400);

  if (!isAcademicEmail(email)) {
    return c.json(
      {
        error: "not_academic",
        message:
          "That doesn't look like a university address. Education pricing needs an " +
          "address issued by your institution (for example yourname@university.edu). " +
          "If your university uses a domain we don't recognise, email hello@getengram.app " +
          "and we'll sort it out by hand.",
        domain: emailDomain(email),
      },
      422,
    );
  }

  // Mail goes out via engram-web, which owns the Resend credentials and the
  // templates — same path every cron nudge uses. Without the website or its
  // bearer nothing can be sent, so say so before writing anything.
  const bearer = websiteBearer(c.env);
  if (!bearer || !c.env.APP_URL) {
    console.error(
      `[student] verify email unavailable for org ${auth.organizationId}: no APP_URL or website bearer`,
    );
    return c.json(EMAIL_UNAVAILABLE, 503);
  }

  // Rate limit per org per day. The token itself is unguessable, so this
  // guards against using us to send mail at someone, not against brute force.
  const recent = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM student_verifications
     WHERE organization_id = ? AND created_at > datetime('now', '-1 day')`,
  )
    .bind(auth.organizationId)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_SENDS_PER_DAY) {
    return c.json(
      {
        error: "rate_limited",
        message: "Too many verification emails today. Try again tomorrow.",
      },
      429,
    );
  }

  // Reuses the API-key generator purely for its CSPRNG output shape; only
  // the hash is persisted, and the raw value is emailed once and forgotten.
  const { raw: token } = generateApiKeyRaw();
  const tokenHash = await hashApiKey(token);
  const id = generateId("stv");

  // Written before the send, so the link works the moment it arrives.
  await c.env.DB.prepare(
    `INSERT INTO student_verifications (id, organization_id, email, token_hash)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(id, auth.organizationId, email, tokenHash)
    .run();

  const outcome = await sendVerifyEmail(c.env, bearer, auth.organizationId, {
    to: email,
    verify_url: `${c.env.APP_URL}/student/confirm?token=${encodeURIComponent(token)}`,
    expires_minutes: TOKEN_TTL_MINUTES,
  });
  const delivered = outcome === "sent";

  // A link that never reached an inbox cannot be redeemed, and its row would
  // use up one of the day's attempts on nothing (the claim flow does the same).
  if (!delivered) {
    await c.env.DB.prepare(`DELETE FROM student_verifications WHERE id = ?`).bind(id).run();
  }

  await audit(
    c.env.DB,
    auth.organizationId,
    auth.apiKeyId,
    "student.verify_sent",
    "organization",
    auth.organizationId,
    { domain: emailDomain(email), delivered },
  );

  // Only an email engram-web accepted is reported as sent.
  if (outcome === "invalid_to") return c.json(INVALID_EMAIL, 400);
  if (outcome === "failed") return c.json(SEND_FAILED, 503);
  return c.json({
    sent: true,
    email,
    expires_minutes: TOKEN_TTL_MINUTES,
  });
});

const INVALID_TOKEN = {
  error: "invalid_token",
  message: "That verification link is invalid or has expired. Request a new one.",
} as const;

studentPublic.post("/confirm", async (c) => {
  const body = await c.req.json<{ token?: unknown } | null>().catch(() => null);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!token) {
    return c.json({ error: "invalid_request", message: "token is required" }, 400);
  }

  const hash = await hashApiKey(token);
  const row = await c.env.DB.prepare(
    `SELECT id, organization_id, email, created_at, consumed_at
     FROM student_verifications WHERE token_hash = ?`,
  )
    .bind(hash)
    .first<{
      id: string;
      organization_id: string;
      email: string;
      created_at: string;
      consumed_at: string | null;
    }>();

  // Unknown, already used, and expired are all reported the same way — a
  // probing caller learns nothing about which tokens ever existed. So is a
  // link whose stored address is not one plain address: a row written before
  // /verify checked addresses must not become the org's university address.
  const expired =
    !!row &&
    Date.now() - new Date(row.created_at + "Z").getTime() >
      TOKEN_TTL_MINUTES * 60 * 1000;
  const address = row ? plainAddress(row.email) : null;
  if (!row || row.consumed_at || expired || !address) {
    return c.json(INVALID_TOKEN, 400);
  }

  const [, recorded] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE student_verifications SET consumed_at = datetime('now') WHERE id = ?`,
    ).bind(row.id),
    c.env.DB.prepare(
      `UPDATE organizations
         SET student_email = ?,
             student_verified_at = datetime('now'),
             student_expires_at = datetime('now', ?)
       WHERE id = ? AND deleted_at IS NULL`,
    ).bind(address, `+${VERIFIED_MONTHS} months`, row.organization_id),
  ]);
  // A deleted organization is not verified; its link is spent all the same.
  if ((recorded?.meta?.changes ?? 0) === 0) {
    return c.json(INVALID_TOKEN, 400);
  }

  await audit(
    c.env.DB,
    row.organization_id,
    "student-verify",
    "student.verified",
    "organization",
    row.organization_id,
    { domain: emailDomain(address) },
  );

  return c.json({
    verified: true,
    email: address,
    expires_in_months: VERIFIED_MONTHS,
  });
});

student.get("/status", async (c) => {
  const auth = c.get("auth");
  const org = await c.env.DB.prepare(
    `SELECT tier, student_email, student_verified_at, student_expires_at
     FROM organizations WHERE id = ?`,
  )
    .bind(auth.organizationId)
    .first<{
      tier: string;
      student_email: string | null;
      student_verified_at: string | null;
      student_expires_at: string | null;
    }>();

  const active =
    !!org?.student_verified_at &&
    !!org.student_expires_at &&
    new Date(org.student_expires_at + "Z").getTime() > Date.now();

  return c.json({
    eligible: active,
    tier: org?.tier ?? "free",
    email: org?.student_email ?? null,
    verified_at: org?.student_verified_at ?? null,
    expires_at: org?.student_expires_at ?? null,
  });
});
