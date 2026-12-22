import { Hono } from "hono";
import type { Context } from "hono";
import { generateId, generateWebhookSecret } from "@getengram/shared";
import {
  insertWebhookEndpoint,
  getWebhookEndpointsByOrg,
  getWebhookEndpointById,
  getWebhookEndpointCount,
  deleteWebhookEndpoint,
} from "@getengram/db";
import { validateWebhookUrl, WEBHOOK_MAX_PER_ORG } from "../services/webhook-url.js";
import {
  WEBHOOK_EVENTS,
  isWebhookEvent,
  listWebhookDeliveries,
  planHasWebhooks,
  sendTestDelivery,
} from "../services/webhooks.js";
import { denyExternalOAuthClient, denyUnlessOwner, denyUnlessScope } from "./guards.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

const webhooks = new Hono<HonoEnv>();

const CONNECTOR_REFUSAL = "Webhooks are managed with an Engram API key, not from a connected app.";

// Owner-only within the org (the #441 floor). A webhook is org-wide
// integration config: it is told about every seat's activity, and its URL
// routinely carries the receiver's own secret.
//
// Never a connected app's (engram#603): an endpoint an app registered would
// go on receiving the org's events after the user disconnected the app.
//
// Every method needs `write`, reading included (engram#895): the list shows
// each endpoint's URL, and a chat or automation hook's URL is itself the
// credential that posts into it. A read-only key is for reading memory.
webhooks.use("*", async (c, next) => {
  // denyUnlessOwner refuses a connected app before a member, so it is given
  // this route's own sentence for one; the explicit check after it stays as
  // a second line.
  const denied =
    denyUnlessOwner(c, "Only the organization owner can manage webhooks.", CONNECTOR_REFUSAL) ??
    denyExternalOAuthClient(c, CONNECTOR_REFUSAL) ??
    denyUnlessScope(c, "write");
  if (denied) return denied;
  await next();
});

/**
 * Registering an endpoint or sending a test needs a plan with webhooks
 * (paid plans, engram#766). Listing, reading the delivery log and deleting
 * do not (engram#895): after a downgrade nothing is sent, and the owner can
 * still see what is registered and remove it.
 */
function denyWithoutPlan(c: Context<HonoEnv>) {
  const auth = c.get("auth");
  if (planHasWebhooks(auth.tier)) return null;
  return c.json(
    {
      error: "feature_not_available",
      message: "Webhooks are available on paid plans. Upgrade at https://getengram.app/pricing",
      tier: auth.tier,
    },
    403,
  );
}

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  events: string;
  active: number;
  created_at: string;
}

async function activeEndpoint(c: Context<HonoEnv>): Promise<EndpointRow | null> {
  const row = (await getWebhookEndpointById(
    c.env.DB,
    c.req.param("id") ?? "",
    c.get("auth").organizationId,
  )) as EndpointRow | null;
  return row && row.active === 1 ? row : null;
}

const notFound = (c: Context<HonoEnv>) =>
  c.json({ error: "not_found", message: "No webhook endpoint with that id." }, 404);

// List webhook endpoints (secrets are never returned again).
webhooks.get("/", async (c) => {
  const auth = c.get("auth");
  const result = await getWebhookEndpointsByOrg(c.env.DB, auth.organizationId);
  const endpoints = ((result.results || []) as unknown as EndpointRow[]).map((ep) => ({
    id: ep.id,
    url: ep.url,
    events: JSON.parse(ep.events || "[]"),
    active: ep.active,
    created_at: ep.created_at,
  }));
  return c.json({ webhooks: endpoints });
});

// Register a webhook endpoint
webhooks.post("/", async (c) => {
  const noPlan = denyWithoutPlan(c);
  if (noPlan) return noPlan;
  const auth = c.get("auth");
  const body = (await c.req.json().catch(() => null)) as { url?: unknown; events?: unknown } | null;
  if (!body || typeof body !== "object") {
    return c.json({ error: "invalid_body", message: "Body must be a JSON object." }, 400);
  }

  // The destination is the SSRF surface (engram#448); the policy lives in
  // one place and is applied again at send time.
  const target = validateWebhookUrl(body.url);
  if (!target.ok) {
    return c.json({ error: "invalid_url", message: target.reason }, 400);
  }

  // Every name must be one we send (engram#895). An unknown one used to be
  // dropped without a word, so a typo, or an event we did not yet offer,
  // registered an endpoint that never heard what it was set up for.
  const requested = Array.isArray(body.events) ? (body.events as unknown[]) : null;
  const unknown = (requested ?? []).filter((e) => !isWebhookEvent(e));
  if (!requested || requested.length === 0 || unknown.length > 0) {
    return c.json(
      {
        error: "invalid_events",
        message: `events must be a non-empty list of: ${WEBHOOK_EVENTS.join(", ")}`,
        ...(unknown.length > 0 ? { unknown } : {}),
        valid_events: WEBHOOK_EVENTS,
      },
      400,
    );
  }
  const events = [...new Set(requested as string[])];

  // Every event fans out to every active endpoint, so an unbounded list is
  // an amplifier: one append becomes N signed POSTs from our egress.
  const existing = await getWebhookEndpointCount(c.env.DB, auth.organizationId);
  if ((existing?.count ?? 0) >= WEBHOOK_MAX_PER_ORG) {
    return c.json(
      {
        error: "webhook_limit_reached",
        message: `An organization can have at most ${WEBHOOK_MAX_PER_ORG} active webhook endpoints. Delete one to add another.`,
      },
      409,
    );
  }

  const id = generateId("whk");
  const secret = generateWebhookSecret();

  // Stored in its canonical form (lowercased host, resolved dot segments) so
  // what we send to is exactly what was validated.
  await insertWebhookEndpoint(c.env.DB, id, auth.organizationId, target.url, events, secret);

  // Return secret ONCE — can never be retrieved again
  return c.json({ id, url: target.url, events, secret }, 201);
});

// An endpoint's recent deliveries: what happened to each, never its payload.
webhooks.get("/:id/deliveries", async (c) => {
  const endpoint = await activeEndpoint(c);
  if (!endpoint) return notFound(c);
  const raw = Number(c.req.query("limit") ?? 50);
  const limit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 100) : 50;
  return c.json({ deliveries: await listWebhookDeliveries(c.env.DB, endpoint.id, limit) });
});

// Send a `ping` to an endpoint now and report what it answered.
webhooks.post("/:id/test", async (c) => {
  const noPlan = denyWithoutPlan(c);
  if (noPlan) return noPlan;
  const endpoint = await activeEndpoint(c);
  if (!endpoint) return notFound(c);
  return c.json(await sendTestDelivery(c.env, endpoint));
});

// Delete a webhook endpoint. Anything still due to it is given up, unsent,
// by the next retry sweep.
webhooks.delete("/:id", async (c) => {
  const endpoint = await activeEndpoint(c);
  if (!endpoint) return notFound(c);
  await deleteWebhookEndpoint(c.env.DB, endpoint.id, c.get("auth").organizationId);
  return c.json({ removed: true });
});

export { webhooks };
