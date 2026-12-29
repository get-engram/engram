import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authMiddleware, timingSafeEqual } from "./middleware/auth.js";
import { rateLimitMiddleware } from "./middleware/rate-limit.js";
import { securityHeaders, UNSUBSCRIBE_PAGE_SECURITY_POLICY } from "./middleware/security-headers.js";
import { createMcpServer } from "./mcp/server.js";
import { deferFor } from "./services/background.js";
import { pruneWebhookDeliveries, sendDueWebhookDeliveries } from "./services/webhooks.js";
import { keys } from "./routes/keys.js";
import { seats } from "./routes/seats.js";
import { webhooks } from "./routes/webhooks.js";
import { usage } from "./routes/usage.js";
import { signup } from "./routes/signup.js";
import { billing, billingSession, billingWebhook } from "./routes/billing.js";
import { admin } from "./routes/admin.js";
import { offers } from "./routes/offers.js";
import { mergeOrgs } from "./routes/merge-orgs.js";
import { adminConsoleSecurityPolicy, dashboardHtml } from "./routes/admin-dashboard.js";
import { account } from "./routes/account.js";
import { privacy } from "./routes/privacy.js";
import { student, studentPublic } from "./routes/student.js";
import { dataExport } from "./routes/export.js";
import { withD1Retry, isDatabaseFull, isTransientD1Error } from "./services/resilient-d1.js";
import { databaseFull } from "./services/writes-paused.js";
import { oauthConnections } from "./routes/oauth-connections.js";
import { memories } from "./routes/memories.js";
import { invites } from "./routes/invites.js";
import { v1 } from "./routes/v1.js";
import { meterApiRequest } from "./middleware/meter.js";
import { restApiPlanGate } from "./middleware/rest-plan.js";
import { attachments, signedFiles } from "./routes/attachments.js";
import { sweepAttachments } from "./services/attachments.js";
import { ATTACHMENT_MAX_FILE_BYTES } from "@getengram/shared";
import { purgeDeletedOrganizations } from "./cron/purge-deleted.js";
import { expireGracePeriods } from "./cron/expire-grace.js";
import { enforceRetentionPolicies } from "./cron/retention-policy.js";
import { sendImportNudges } from "./cron/import-nudge.js";
import { sendMaxoutNudges } from "./cron/maxout-nudge.js";
import { sendActivationNudges } from "./cron/activation-nudge.js";
import { sendRecallNudges } from "./cron/recall-nudge.js";
import { sendStudentReverifyReminders } from "./cron/student-reverify.js";
import { pruneExpiredOAuthTokens } from "./cron/prune-oauth-tokens.js";
import { enforceAuditRetention } from "./cron/audit-retention.js";
import { pruneStripeWebhookEvents } from "./cron/prune-stripe-events.js";
import { reconcileStripeToD1 } from "./cron/reconcile-stripe.js";
export { DrainerDO } from "./services/drainer-do.js";
export { ChunkMoverDO } from "./services/chunk-mover-do.js";
import { sendWeeklyDigests } from "./cron/weekly-digest.js";
import { UNSUBSCRIBE_LINK_EMAILS, unsubscribeSigValid, userUnsubscribeSigValid } from "./services/secrets.js";
import { FINISH_SIGNUP, FINISH_SIGNUP_RESEND } from "./services/finish-signup-campaign.js";
import { sendShareNudge } from "./cron/share-nudge.js";
import { sendDailyReport } from "./services/daily-report.js";
import { runCampaignTick } from "./services/campaign-runs.js";
import { oauth } from "./oauth/router.js";
import {
  originOf,
  protectedResourceMetadata,
  authorizationServerMetadata,
} from "./oauth/metadata.js";
import type { Env, AuthContext } from "./types.js";
import { OrgMovingError, SHARD_BINDING } from "./services/shards.js";
import { startNightlyChunkClears } from "./cron/chunk-clear.js";
import { watchDatabaseSizes } from "./services/storage-watch.js";

type HonoEnv = {
  Bindings: Env;
  Variables: { auth: AuthContext };
};

const app = new Hono<HonoEnv>();

// Response hardening on every route (engram#459) — the policy is documented
// on the middleware. Registered first so it wraps everything below it,
// including the responses onError and bodyLimit produce.
app.use("*", securityHeaders);

// Global request body cap: the transport-level backstop against a
// multi-megabyte payload (compressed bombs, giant metadata, oversized vault
// blobs) reaching a handler at all, bounding worst-case memory in the 128 MB
// isolate. The append schemas bound how many messages a request carries, not
// how long each one is: a body is clipped to MAX_MESSAGE_CONTENT_CHARS only
// after the request is parsed. So a full batch of long messages can exceed this
// cap (200 x 100k characters is over 20 MB), and clients batch by size: the CLI
// keeps each request to at most 2 MB of content and halves a batch this refuses
// (engram#750).
// An uploaded image or file (engram#829) is the one body allowed past 8 MB:
// up to ATTACHMENT_MAX_FILE_BYTES, which the route checks again.
const defaultBodyLimit = bodyLimit({ maxSize: 8 * 1024 * 1024 });
const attachmentBodyLimit = bodyLimit({ maxSize: ATTACHMENT_MAX_FILE_BYTES });
app.use("*", (c, next) =>
  c.req.method === "POST" && /^\/api\/attachments\/?$/.test(c.req.path)
    ? attachmentBodyLimit(c, next)
    : defaultBodyLimit(c, next),
);

// Global error handler — catches any uncaught exception and returns a
// structured 500 instead of letting Cloudflare surface `scriptThrewException`.
// The real error is logged server-side; the response body is generic so an
// internal message (a query fragment, a stack detail) is never disclosed to
// the caller.
app.onError((err, c) => {
  // Honor deliberate HTTP errors (bodyLimit's 413, any hand-thrown
  // HTTPException) with their real status + body — the generic-500 rewrite
  // below is only for genuinely uncaught exceptions, and must not mask a 4xx
  // as a 500.
  if (err instanceof HTTPException) {
    return err.getResponse();
  }
  // Transient D1 pressure (the "D1 overloaded" 7429 class, busy/timeout/
  // dropped-connection) is not a bug — it's back-pressure. Returning a blanket
  // 500 turned one hot D1 period into a full API outage with nothing telling
  // the client to slow down; a 503 + Retry-After lets callers retry instead of
  // hammering a struggling database. (The CLI daemon retries a 503 on its next
  // flush; honoring Retry-After is engram#596.)
  // An account being moved between databases (engram#394): a pause, not a
  // failure. Clients retry a 503.
  // A request already past routing may hit the database seal directly.
  if (err.message?.includes("ENGRAM_MOVE_SEALED")) {
    c.header("Retry-After", "30");
    return c.json({ error: "service_unavailable", message: "This account's memory is being moved. Try again in a minute." }, 503);
  }
  if (err instanceof OrgMovingError) {
    c.header("Retry-After", String(err.retryAfterSeconds));
    return c.json({ error: "service_unavailable", message: err.message }, 503);
  }
  const msg = err.message || "";
  // Shares the retry layer's predicate so the two can't drift. It is kept at
  // least as broad as the regex it replaced — reaching here means retries were
  // already exhausted, i.e. sustained pressure rather than a brief collision.
  if (isTransientD1Error(err)) {
    console.error(`[error] ${c.req.method} ${c.req.path}: transient D1 — ${msg}`);
    c.header("Retry-After", "2");
    return c.json(
      { error: "service_unavailable", message: "The service is briefly overloaded. Retry shortly." },
      503,
    );
  }
  if (isDatabaseFull(err)) {
    console.error(`[error] ${c.req.method} ${c.req.path}: database full — ${msg}`);
    return databaseFull().getResponse();
  }
  console.error(`[error] ${c.req.method} ${c.req.path}: ${msg}`);
  return c.json(
    { error: "internal_error", message: "An internal error occurred." },
    500,
  );
});

// Health check
app.get("/health", (c) => {
  return c.json({ status: "ok", service: "engram-mcp-server", version: "0.2.0" });
});

// Connector directories may discover the icon from the MCP hostname.
// Keep it public and reuse the website's approved favicon.
app.on(["GET", "HEAD"], "/favicon.ico", (c) =>
  c.redirect("https://getengram.app/favicon.ico", 302),
);

// OAuth 2.1 discovery (RFC 9728 / RFC 8414) — public, enable MCP clients like
// ChatGPT and Claude to auto-discover and connect via OAuth.
app.get("/.well-known/oauth-protected-resource", (c) =>
  c.json(protectedResourceMetadata(originOf(c.req.url))),
);
app.get("/.well-known/oauth-authorization-server", (c) =>
  c.json(authorizationServerMetadata(originOf(c.req.url))),
);

// OpenAI App Directory domain-ownership verification. Serves the challenge
// token (a public proof, not a secret) at the well-known path OpenAI checks.
const OPENAI_APPS_CHALLENGE_TOKEN = "wcJv6LrYXHjM7WuahvvnVsS-MHiXsf198fF43dpFkB8";
app.get("/.well-known/openai-apps-challenge", (c) =>
  c.text(OPENAI_APPS_CHALLENGE_TOKEN),
);

// OAuth authorization server endpoints (register, authorize, token).
app.route("/oauth", oauth);

// MCP endpoint — POST only for stateless transport. GET (SSE listen) and
// DELETE (session teardown) are not supported without server-side sessions.
// Returning 405 immediately prevents Cloudflare from killing the request as
// "hung" (scriptThrewException) when clients like Claude Code poll with GET.
app.get("/mcp", (c) =>
  c.json({ error: "method_not_allowed", message: "This server is stateless. Use POST for MCP requests." }, 405),
);
app.delete("/mcp", (c) =>
  c.json({ error: "method_not_allowed", message: "This server is stateless. Session deletion is not supported." }, 405),
);
app.post("/mcp", authMiddleware, rateLimitMiddleware, meterApiRequest, async (c) => {
  const auth = c.get("auth");
  // The request's waitUntil goes to the tools, so the webhook deliveries a
  // write starts are still sent after the tool's answer (engram#895).
  const server = createMcpServer(c.env, auth, deferFor(c));

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw);
  } catch (err) {
    // Hand the failure to app.onError so the transport path gets exactly the
    // policy every other route has: transient D1 pressure becomes a 503 with
    // Retry-After, anything else is logged server-side and answered with a
    // generic body. This catch used to echo err.message to the caller — a
    // D1 fragment or an SDK internal, verbatim — which the global handler
    // was written specifically never to do (engram#458). A non-Error throw
    // is wrapped so Hono routes it to onError instead of letting the isolate
    // surface scriptThrewException.
    throw err instanceof Error ? err : new Error(String(err));
  }
});

// CORS for browser-originated calls from the marketing site + dashboard.
// /signup and /api/* both need this; the Stripe webhook does not (it's
// called by Stripe's servers, not a browser).
const BROWSER_ORIGINS = [
  "https://getengram.app",
  "https://www.getengram.app",
  "http://localhost:3000",
];

app.use(
  "/signup",
  cors({
    origin: BROWSER_ORIGINS,
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  }),
);
app.route("/signup", signup);

// Unsubscribe from lifecycle email (engram#256): the signed link in the
// weekly digest and the reminder emails, no login needed. The link is signed
// with UNSUBSCRIBE_HMAC_KEY (services/secrets.ts, engram#456).
//
// GET changes nothing (engram#736). Mail security gateways fetch every link
// in a message to check it, on delivery or when it is opened. While GET did
// the opt-out, that fetch alone unsubscribed people who never saw the link,
// and the unsubscribe numbers counted the scanners. GET shows a page with
// one Unsubscribe button, and POST to the same URL does the opt-out. That
// POST is also the RFC 8058 one-click endpoint: for an email whose
// List-Unsubscribe header names this link and that carries
// List-Unsubscribe-Post, a mail client's own Unsubscribe button posts here
// without opening a page. The answer is never a redirect, which RFC 8058
// forbids.
/** An unsubscribe page: fixed text only, nothing taken from the request. */
function unsubscribePage(title: string, heading: string, content: string): string {
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#27272a"><h1 style="font-size:1.4rem">${heading}</h1>${content}<p><a href="https://getengram.app">getengram.app</a></p>`;
}

const STILL_SENT = "Emails about your account, billing and security still arrive when needed.";

/** The page a link opens. Its form has no action, so it posts back to the link itself. */
const UNSUBSCRIBE_CONFIRM_PAGE = unsubscribePage(
  "Unsubscribe",
  "Unsubscribe from Engram emails?",
  `<p>You'll stop getting the weekly digest and our reminder emails. ${STILL_SENT}</p><form method="post"><button type="submit" style="font:inherit;padding:.5rem 1rem">Unsubscribe</button></form>`,
);

const UNSUBSCRIBED_PAGE = unsubscribePage(
  "Unsubscribed",
  "You're unsubscribed",
  `<p>No more weekly digest or reminder emails. ${STILL_SENT}</p>`,
);

/** The org an unsubscribe link names, or null when the link isn't signed. */
async function unsubscribeLinkOrg(env: Env, org: string | undefined, sig: string | undefined): Promise<string | null> {
  return org && sig && (await unsubscribeSigValid(env, org, sig)) ? org : null;
}

// A link can name a website account instead of an org (?user=, engram#781):
// the finish-sign-up email goes to people who never got in, so they have no
// org yet. The address it opts out is the one that email went to, found in
// the campaign's claims by the account id. Opting it out writes it to
// email_opt_outs, which an org made later with it inherits (packages/db,
// queries/organizations.ts), and opts out any org that already has it.

/** Whether a request's link names a website account (?user=) rather than an org. */
function isUserLink(c: { req: { query(name: string): string | undefined } }): boolean {
  return c.req.query("org") === undefined && c.req.query("user") !== undefined;
}

/**
 * The account a user link names and the address the finish-sign-up email
 * went to there: address null when none did (a test copy). Null when the
 * link isn't signed.
 */
async function unsubscribeLinkUser(
  env: Env,
  user: string | undefined,
  sig: string | undefined,
): Promise<{ user: string; address: string | null } | null> {
  if (!user || !sig || !(await userUnsubscribeSigValid(env, user, sig))) return null;
  // Either send's claim: the second (engram#783) went to people the first
  // reached, and its link names the account engram-web listed then.
  const row = await env.DB.prepare(
    "SELECT email FROM campaign_sends WHERE campaign IN (?, ?) AND org_id = ? LIMIT 1",
  )
    .bind(FINISH_SIGNUP, FINISH_SIGNUP_RESEND, user)
    .first<{ email: string }>();
  return { user, address: row?.email ?? null };
}

/**
 * Opt out the address a user link names, and any org with it. The
 * unsubscribe is credited to the latest finish-sign-up email to that
 * address, only when this request is what opted it out.
 */
async function optOutAddress(env: Env, user: string, address: string): Promise<void> {
  const [recorded] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO email_opt_outs (email, user_id, source) VALUES (?, ?, ?)").bind(
      address,
      user,
      FINISH_SIGNUP,
    ),
    env.DB.prepare(
      "UPDATE organizations SET digest_opt_out = 1, digest_opt_out_at = COALESCE(digest_opt_out_at, datetime('now')) WHERE lower(trim(email)) = ? AND digest_opt_out = 0",
    ).bind(address),
  ]);
  if ((recorded.meta.changes ?? 0) === 0) return;
  try {
    // engram-web logs this email with no org and the address it went to.
    await env.DB.prepare(
      `UPDATE email_log SET unsubscribed_at = datetime('now')
       WHERE id = (SELECT id FROM email_log INDEXED BY idx_email_log_type
                   WHERE type = ? AND lower(trim(recipient)) = ?
                   ORDER BY sent_at DESC LIMIT 1)
         AND unsubscribed_at IS NULL`,
    )
      .bind(FINISH_SIGNUP, address)
      .run();
  } catch {
    // The opt-out already stuck; only the credit is lost.
  }
}

app.get("/email/unsubscribe", async (c) => {
  if (isUserLink(c)) {
    const link = await unsubscribeLinkUser(c.env, c.req.query("user"), c.req.query("sig"));
    if (link === null) return c.text("Invalid link.", 400);
    if (link.address !== null) {
      const out = await c.env.DB.prepare("SELECT 1 AS out FROM email_opt_outs WHERE email = ?")
        .bind(link.address)
        .first();
      if (out) return c.html(UNSUBSCRIBED_PAGE);
    }
    c.header("Content-Security-Policy", UNSUBSCRIBE_PAGE_SECURITY_POLICY);
    return c.html(UNSUBSCRIBE_CONFIRM_PAGE);
  }
  const org = await unsubscribeLinkOrg(c.env, c.req.query("org"), c.req.query("sig"));
  if (org === null) return c.text("Invalid link.", 400);
  const row = await c.env.DB.prepare("SELECT digest_opt_out FROM organizations WHERE id = ?")
    .bind(org)
    .first<{ digest_opt_out: number }>();
  if (row?.digest_opt_out === 1) return c.html(UNSUBSCRIBED_PAGE);
  // The shared HTML policy forbids forms; this page's one form posts here.
  c.header("Content-Security-Policy", UNSUBSCRIBE_PAGE_SECURITY_POLICY);
  return c.html(UNSUBSCRIBE_CONFIRM_PAGE);
});

app.post("/email/unsubscribe", async (c) => {
  if (isUserLink(c)) {
    const link = await unsubscribeLinkUser(c.env, c.req.query("user"), c.req.query("sig"));
    if (link === null) return c.text("Invalid link.", 400);
    if (link.address !== null) await optOutAddress(c.env, link.user, link.address);
    return c.html(UNSUBSCRIBED_PAGE);
  }
  const org = await unsubscribeLinkOrg(c.env, c.req.query("org"), c.req.query("sig"));
  if (org === null) return c.text("Invalid link.", 400);
  const optOut = await c.env.DB.prepare(
    "UPDATE organizations SET digest_opt_out = 1, digest_opt_out_at = COALESCE(digest_opt_out_at, datetime('now')) WHERE id = ? AND digest_opt_out = 0",
  )
    .bind(org)
    .run();
  // Credit the unsubscribe to the email that (almost certainly) carried the
  // link: the latest email to this org of a kind that has one. A welcome
  // email or a team invite sent since has no link, so it is never the one
  // (engram#745). The senders log each of these emails with its org. Only
  // when this request is what opted the org out, so a second click, or a
  // mail client's retry, isn't counted again against a later email.
  if ((optOut.meta.changes ?? 0) > 0) {
    try {
      await c.env.DB.prepare(
        `UPDATE email_log SET unsubscribed_at = datetime('now')
         WHERE id = (SELECT id FROM email_log
                     WHERE org_id = ? AND type IN (${UNSUBSCRIBE_LINK_EMAILS.map(() => "?").join(", ")})
                     ORDER BY sent_at DESC LIMIT 1)
           AND unsubscribed_at IS NULL`,
      )
        .bind(org, ...UNSUBSCRIBE_LINK_EMAILS)
        .run();
    } catch {
      // email_log may predate migration 0031 mid-deploy; the opt-out already stuck.
    }
  }
  return c.html(UNSUBSCRIBED_PAGE);
});

// Open-tracking pixel (migration 0029) — referenced from transactional
// emails. Public by necessity (mail clients fetch it); the id is an
// unguessable UUID minted at send time, and a miss is a silent no-op.
// Always returns the 1x1 GIF regardless, so nothing renders as broken.
const PIXEL_GIF = Uint8Array.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00,
  0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00,
  0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
]);
app.get("/email/open", async (c) => {
  const id = c.req.query("id") ?? "";
  if (/^[0-9a-f-]{36}$/i.test(id)) {
    try {
      await c.env.DB.prepare(
        "UPDATE email_log SET opened_at = datetime('now') WHERE id = ? AND opened_at IS NULL",
      )
        .bind(id)
        .run();
    } catch {
      // Table may not exist yet mid-deploy; the pixel must never error.
    }
  }
  return c.body(PIXEL_GIF, 200, {
    "Content-Type": "image/gif",
    "Cache-Control": "no-store, max-age=0",
  });
});

// Team invite accept flow (engram#263) — public routes keyed by an
// unguessable single-use token; POST verifies the invitee's Supabase JWT.
app.use(
  "/invites/*",
  cors({
    origin: BROWSER_ORIGINS,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  }),
);
app.route("/invites", invites);

// Emailed offer links (engram#763) — public, verified by the link's own
// signature. Called by the website's server, so no CORS.
app.route("/offers", offers);

// Stripe webhook — public, verified by HMAC signature instead of API key.
// Mounted BEFORE the /api/* auth middleware so it isn't gated.
app.get("/student-partners/:code", async c => {
  const partner = await c.env.DB.prepare(`SELECT p.name FROM student_partners p
    JOIN organizations o ON p.owner_id=o.id WHERE p.code=? AND p.status='approved'
    AND o.deleted_at IS NULL`).bind(c.req.param("code")).first();
  return partner ? c.json({ ...partner, proAnnual: Boolean(c.env.STRIPE_PRICE_ID_PRO_YEAR), annual: Boolean(c.env.STRIPE_PRICE_ID_STUDENT_YEAR) }) : c.notFound();
});
app.route("/billing/webhook", billingWebhook);

// Public session verification — lets the upgrade success page look up the
// org after a Stripe checkout without needing an API key.
app.use(
  "/billing/verify-session",
  cors({
    origin: BROWSER_ORIGINS,
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["Content-Type"],
  }),
);
app.route("/billing/verify-session", billingSession);

// Admin dashboard — serves SPA HTML (auth handled client-side via sessionStorage).
// The console's own CSP allows its inline script and style by hash
// (engram#514); securityHeaders is set-if-absent, so this header wins over
// the shared HTML policy.
app.get("/admin", async (c) => {
  c.header("Content-Security-Policy", await adminConsoleSecurityPolicy());
  return c.html(dashboardHtml);
});

// Admin API routes — protected by ADMIN_SECRET, not API key auth.
app.use(
  "/admin/*",
  cors({
    origin: BROWSER_ORIGINS,
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400,
  }),
);
app.use("/admin/*", async (c, next) => {
  const auth = c.req.header("Authorization");
  const secret = (c.env as Env & { ADMIN_SECRET: string }).ADMIN_SECRET;
  // Constant-time compare, same as the ADMIN_SECRET path in authMiddleware:
  // a `!==` on the bearer leaks the matching-prefix length through timing.
  if (!secret || !auth?.startsWith("Bearer ") || !timingSafeEqual(auth.slice(7), secret)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
});
app.route("/admin", admin);
// Same "/admin/*" ADMIN_SECRET middleware above guards this router too.
app.route("/admin", mergeOrgs);

// REST API routes (all require auth). CORS runs before the auth middleware
// so preflight OPTIONS requests succeed without a bearer token.
app.use(
  "/api/*",
  cors({
    origin: BROWSER_ORIGINS,
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400,
  }),
);
// Mounted BEFORE authMiddleware: redeeming a student verification link is a
// browser following an email and carries no API key — the one-time token is
// the credential. Registered first, so Hono answers it here and the auth
// middleware below never runs for this one path.
app.route("/api/student", studentPublic);

// A signed link to one kept file (engram#829): the signature is the credential.
app.route("/files", signedFiles);

app.use("/api/*", authMiddleware);

// Billing routes are exempt from rate limiting — never block someone trying to pay.
app.route("/api/billing", billing);

app.use("/api/*", rateLimitMiddleware);
app.route("/api/keys", keys);
app.route("/api/seats", seats);
app.route("/api/webhooks", webhooks);
app.route("/api/usage", usage);
app.route("/api/account", account);
app.route("/api/privacy", privacy);
app.route("/api/student", student);
app.route("/api/export", dataExport);
// Same export under the REST prefix the docs and the REST error table
// describe (engram#544) — mounted before meterApiRequest on purpose: a
// portability export is not API usage.
app.route("/api/v1/export", dataExport);
app.route("/api/oauth/connections", oauthConnections);
app.route("/api/memories", memories);
// Outside /api/v1: keeping files is a plan feature, not an API one (engram#829).
app.route("/api/attachments", attachments);

// Public REST API (engram#287) — the six MCP memory tools as REST
// endpoints, metered as API usage.
// A paid-plan feature (engram#810). Ahead of the meter: a refused request is
// not API usage.
app.use("/api/v1/*", restApiPlanGate);
app.use("/api/v1/*", meterApiRequest);
app.route("/api/v1", v1);

/**
 * Give an env a retrying DB (engram#469). Wrapping at the entry points rather
 * than per call site means a query added later is covered by default.
 * Exported so it can be tested and so every entry point — including the
 * Durable Object — can apply it explicitly.
 */
export function resilient<E>(env: E): E {
  const e = env as ({ DB?: D1Database } & Record<string, unknown>) | undefined;
  // Health checks and some tests invoke fetch with no env, or a partial one.
  if (!e?.DB) return env;
  const out: Record<string, unknown> = { ...e, DB: withD1Retry(e.DB) };
  // Shards (engram#394) get the same retry layer as the main database.
  for (const name of Object.keys(e)) {
    if (SHARD_BINDING.test(name)) out[name] = withD1Retry(e[name] as D1Database);
  }
  return out as E;
}

export default {
  // Signature mirrors Hono's own (env and ctx optional) so existing callers,
  // including the tests that fetch /health with no env at all, keep working.
  fetch(
    request: Request,
    env?: Parameters<typeof app.fetch>[1],
    ctx?: ExecutionContext,
  ) {
    return app.fetch(request, resilient(env), ctx);
  },
  async scheduled(event: ScheduledEvent, rawEnv: Env, _ctx: ExecutionContext) {
    const env = resilient(rawEnv);
    // Crons (see wrangler.toml [triggers]):
    //   */2 * * * *  — campaign email started or scheduled from /admin, one batch a tick
    //                  — webhook deliveries due: retries, and first attempts cut short
    //   */10 * * * * — D1 latency and size checks, then the Stripe->D1 tier
    //                  reconcile (self-heals missed webhooks)
    //   03:00 UTC — GDPR purge of soft-deleted orgs
    //   13:00 UTC — daily ops report, emailed via engram-web
    if (event.cron === "*/2 * * * *") {
      // MUST return here, like every branch: anything that falls through
      // runs the 03:00 jobs. Campaign email the worker sends by itself
      // (engram#773): the next batch of each run started from /admin, the
      // start of a run whose scheduled time has come (engram#785), and one
      // small query when there is neither.
      try {
        await runCampaignTick(env);
      } catch (err) {
        console.error(`[campaign] tick FAILED: ${err instanceof Error ? err.message : err}`);
      }
      // Webhook deliveries that are due: retries after a failed attempt, and
      // any first attempt the runtime cut short (engram#895). Isolated, like
      // the campaign tick, so neither can starve the other.
      try {
        const sweep = await sendDueWebhookDeliveries(env);
        if (sweep.claimed > 0) {
          console.log(
            `[webhooks] sweep: ${sweep.delivered} delivered, ${sweep.failed} failed, ${sweep.given_up} given up of ${sweep.claimed}`,
          );
        }
      } catch (err) {
        console.error(`[webhooks] sweep FAILED: ${err instanceof Error ? err.message : err}`);
      }
      return;
    }
    if (event.cron === "*/10 * * * *") {
      // MUST return here — falling through would run the daily purge/nudge
      // branch every tick.
      // Reconcile D1 tier/cancel state against live Stripe so a missed/late
      // webhook (an upgrade not showing, a dropped cancellation) self-heals.
      // Safe fleet-wide — the shared sync logic never downgrades on an empty
      // Stripe result.
      //
      // NOTE: the content->R2 drain cron used to live here on a per-minute
      // trigger. The drain COMPLETED (messages_content: 0 bytes inline) but
      // the tick kept fanning out 10 parallel sub-invocations that scanned the
      // 3.4M-row messages table every minute to find nothing — chronic D1
      // load that contributed to "D1 overloaded" (7429) incidents. Removed;
      // /admin/backfill-content-to-r2 and the DrainerDO remain for on-demand
      // use if inline content ever reappears.
      // D1 latency early-warning: time one indexed point-read. Sustained
      // multi-second latency preceded the Aug 2026 "D1 overloaded" (7429)
      // incident by hours — this makes it visible in the worker logs while
      // it is still just "slow". (Trend also lands in the daily report.)
      try {
        const t0 = Date.now();
        // Deliberately the RAW handle: this probe is the early-warning signal
        // for D1 pressure, and measuring it through the retry layer would hide
        // exactly the condition it exists to detect — a hard overload would
        // come back "fast" after a silent retry, or not log at all.
        await rawEnv.DB.prepare("SELECT id FROM organizations LIMIT 1").first();
        const ms = Date.now() - t0;
        if (ms > 3000) console.error(`[d1-latency] WARNING: probe took ${ms}ms (>3s) — D1 under pressure`);
      } catch (err) {
        console.error(`[d1-latency] probe FAILED: ${err instanceof Error ? err.message : err}`);
      }
      // How full each database is: a reading an hour, and an email when one
      // passes 90% or 95% of D1's 10 GB (engram#862).
      try {
        await watchDatabaseSizes(env);
      } catch (err) {
        console.error(`[storage] watch FAILED: ${err instanceof Error ? err.message : err}`);
      }
      try {
        const { checked, changed, errors, unlinked } = await reconcileStripeToD1(env);
        if (changed > 0 || errors > 0)
          console.log(
            `[reconcile] ${changed}/${checked} tier(s) updated, ${unlinked} foreign customer(s) unlinked, ${errors} error(s)`,
          );
      } catch (err) {
        console.error(`[reconcile] FAILED: ${err instanceof Error ? err.message : err}`);
      }
      return;
    }
    if (event.cron === "0 13 * * *") {
      // Isolated so a report failure can't swallow the Monday digests —
      // and vice versa. sendDailyReport retries for a few minutes, then
      // emails a failure notice: the worker logs are not kept, and three
      // reports once went missing with no trace (engram#569).
      try {
        await sendDailyReport(env);
      } catch (err) {
        console.error(`[cron] daily report FAILED: ${err instanceof Error ? err.message : err}`);
      }
      // Weekly memory digest (engram#256) — Mondays only.
      if (new Date(event.scheduledTime).getUTCDay() === 1) {
        try {
          const digests = await sendWeeklyDigests(env);
          if (digests > 0) console.log(`[cron] Sent ${digests} weekly digest(s)`);
        } catch (err) {
          console.error(`[cron] weekly digests FAILED: ${err instanceof Error ? err.message : err}`);
        }
        // Share-drafts nudge: blog posts from the last 7 days -> paste-ready
        // X/LinkedIn drafts emailed to the owner. Isolated like the digests.
        try {
          const nudged = await sendShareNudge(env);
          if (nudged > 0) console.log(`[cron] Share drafts sent for ${nudged} post(s)`);
        } catch (err) {
          console.error(`[cron] share nudge FAILED: ${err instanceof Error ? err.message : err}`);
        }
      }
      return;
    }
    // The 03:00 branch. Each job is ISOLATED: without this, a single throw
    // (e.g. the GDPR purge OOMing on a large org) silently skipped every job
    // after it — grace expiry, retention deletion, and all lifecycle nudges.
    // The compliance jobs (purge, grace, retention) matter most, so they run
    // first; a failure in any one is logged with context and the rest still
    // run. `runJob` also feeds a heartbeat so a silently-failing cron is
    // observable rather than invisible (the daily report had stopped once
    // with nobody noticing).
    const failures: string[] = [];
    async function runJob(name: string, fn: () => Promise<number>): Promise<void> {
      try {
        const n = await fn();
        if (n > 0) console.log(`[cron] ${name}: ${n}`);
      } catch (err) {
        failures.push(name);
        console.error(`[cron] ${name} FAILED: ${err instanceof Error ? err.message : err}`);
      }
    }

    await runJob("purge expired orgs", () => purgeDeletedOrganizations(env));
    await runJob("expire grace periods", () => expireGracePeriods(env));
    // Enterprise custom-retention policies (engram#289) — no-op unless an
    // admin has explicitly set retention_policy_days on an org.
    await runJob("retention policy", () => enforceRetentionPolicies(env));
    // Kept files (engram#829): uploads no message used within a day, and
    // files a delete left behind when it stopped between its steps.
    await runJob("sweep attachments", async () => {
      const { unlinked, orphaned } = await sweepAttachments(env);
      return unlinked + orphaned;
    });
    // D1 hygiene (engram#469): reclaim dead OAuth tokens nightly, and hold
    // audit_log to its stated retention floor instead of an emergency wipe.
    //
    // These run with the other compliance jobs, BEFORE the lifecycle nudges.
    // They were originally appended after them, at the very end of a chain of
    // ten sequential jobs — several of which make a network call per org
    // across ~2,500 orgs — and in two nights they never executed once: tokens
    // that expired on 2026-06-30 were still present, while the prune's own
    // query matched a full 500-row batch on the first try. Marketing email
    // must not be able to starve data hygiene.
    await runJob("prune oauth tokens", () => pruneExpiredOAuthTokens(env));
    await runJob("audit retention", () => enforceAuditRetention(env));
    // Stripe webhook idempotency ledger (engram#454): rows past the retry
    // horizon are dead weight; see cron/prune-stripe-events.ts.
    await runJob("prune stripe events", () => pruneStripeWebhookEvents(env));
    // Finished webhook deliveries past the 30-day log window (engram#895).
    await runJob("prune webhook deliveries", () => pruneWebhookDeliveries(env));
    // Import-first onboarding (engram#253): one nudge per org that signed up
    // yesterday and hasn't stored anything yet.
    await runJob("import nudges", () => sendImportNudges(env));
    // Maxout upgrade nudge: free orgs that filled their 10k-message memory.
    await runJob("maxout nudges", () => sendMaxoutNudges(env));
    // Activation nudge: dormant orgs (signed up 7d ago, still empty).
    await runJob("activation nudges", () => sendActivationNudges(env));
    // Recall nudge: saved a memory but never had a search return a hit — the
    // funnel's biggest measured leak (177 saved vs 50 recalled, 2026-08).
    await runJob("recall nudges", () => sendRecallNudges(env));
    // Student verifications lapse after 12 months; remind 14 days out.
    await runJob("student re-verify", () => sendStudentReverifyReminders(env));
    // Chunk text to R2 (engram#384, engram#820): empty the D1 copy of the
    // chunks saved since the last clear, in every database (engram#394).
    await runJob("chunk clear", () => startNightlyChunkClears(rawEnv));

    // Heartbeat: one line every run naming which jobs (if any) failed, so a
    // partial cron failure is greppable instead of silent.
    if (failures.length > 0) {
      console.error(`[cron] 03:00 completed with ${failures.length} failed job(s): ${failures.join(", ")}`);
    } else {
      console.log("[cron] 03:00 completed: all jobs ok");
    }
  },
};
