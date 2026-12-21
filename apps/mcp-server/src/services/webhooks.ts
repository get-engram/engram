import { getConversationById, getWebhookEndpointsByOrg } from "@getengram/db";
import { generateId, TIER_LIMITS } from "@getengram/shared";
import { validateWebhookUrl, WEBHOOK_DELIVERY_TIMEOUT_MS } from "./webhook-url.js";
import { dbFor, orgDatabaseArgs } from "./shards.js";
import { DEFAULT_CONVERSATION_TITLE, findOrCreateDefaultConversation } from "./conversation.js";
import type { Defer } from "./background.js";
import type { Env } from "../types.js";

/**
 * Webhooks (engram#895): a signed POST to each of an organization's
 * endpoints when its memory changes.
 *
 * Delivery is at least once. An event is written down as one
 * webhook_deliveries row per subscribed endpoint BEFORE the write that caused
 * it answers, so it outlives the request. It is then sent right away in the
 * background (ctx.waitUntil). Anything not delivered — a receiver that was
 * down, an attempt the runtime cut short — is sent again by the two-minute
 * cron on a backoff schedule. A delivery keeps its id across attempts, and
 * receivers dedupe on it (X-Engram-Delivery).
 *
 * Never sent: events about a private conversation (it is visible only to
 * the seat that created it, and an endpoint belongs to the whole
 * organization), and anything once the plan no longer includes webhooks.
 *
 * Until this, every write path called the dispatch without awaiting it or
 * handing it to waitUntil, so the runtime dropped it with the response and
 * nothing retried: webhooks were sold and almost never arrived.
 */

export const WEBHOOK_EVENTS = [
  "conversation.created",
  "conversation.deleted",
  "messages.appended",
  "message.updated",
  "message.deleted",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export function isWebhookEvent(value: unknown): value is WebhookEvent {
  return typeof value === "string" && (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

/**
 * Minutes to wait after each failed attempt. One delivery gets at most one
 * more attempt than there are entries: 8, over about 44 hours.
 */
export const WEBHOOK_RETRY_MINUTES = [1, 5, 30, 120, 360, 720, 1440] as const;
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_MINUTES.length + 1;

/**
 * How long a delivery being sent in the background belongs to that attempt
 * before the sweep may take it over. Far past the delivery timeout, so a
 * receiver is never sent the same delivery twice at once.
 */
const BACKGROUND_LEASE_MINUTES = 2;
/** The same, for a batch the sweep has claimed. */
const SWEEP_LEASE_MINUTES = 5;
/** Deliveries one sweep takes at most; the rest wait for the next tick. */
export const WEBHOOK_SWEEP_BATCH = 50;
/** Sends in flight at once within one sweep. */
const SWEEP_CONCURRENCY = 10;
/** A finished delivery stays in the endpoint's log this long. */
export const WEBHOOK_LOG_DAYS = 30;
const PRUNE_BATCH = 500;
const PRUNE_MAX_BATCHES = 20;

const USER_AGENT = "Engram-Webhooks/1.0 (+https://getengram.app/docs/webhooks)";

/** Whether a plan includes webhooks. Unknown plan names do not. */
export function planHasWebhooks(tier: string | null | undefined): boolean {
  if (!tier) return false;
  const limits = (TIER_LIMITS as Record<string, { webhooks?: boolean } | undefined>)[tier];
  return limits?.webhooks === true;
}

/** SQLite's datetime('now') form, which every time column here is written in. */
export function sqliteTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

const plusMinutes = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

/** The organization an event belongs to: an AuthContext fits. */
export interface WebhookOrg {
  organizationId: string;
  tier: string;
}

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  events: string;
}

/** An event, and the endpoints that are to hear about it. */
export interface PreparedWebhookEvent {
  event: WebhookEvent;
  data: Record<string, unknown>;
  endpoints: { id: string; url: string; secret: string }[];
}

/** One delivery to send: an event's payload, to one endpoint. */
interface OutgoingDelivery {
  id: string;
  url: string;
  secret: string;
  event: string;
  payload: string;
  /** Attempts already made. */
  attempts: number;
}

interface AttemptOutcome {
  ok: boolean;
  /** The receiver's status; 0 when there was no response. */
  status: number;
  error: string | null;
  /** True when trying again cannot help. */
  final?: boolean;
}

function subscribedTo(endpoint: EndpointRow, event: string): boolean {
  try {
    const events: unknown = JSON.parse(endpoint.events || "[]");
    return Array.isArray(events) && events.includes(event);
  } catch {
    return false;
  }
}

/**
 * Who is to hear about an event: null when nobody is. Decided before a delete
 * (the conversation has to still exist for its visibility to be read) and
 * after any other write. Never throws: a notification must not fail, or
 * block, the write it reports on.
 *
 * `visibility` is the conversation's, when the caller already knows it; it is
 * read otherwise. A conversation that cannot be found sends nothing.
 */
export async function prepareWebhookEvent(
  env: Env,
  org: WebhookOrg,
  event: WebhookEvent,
  data: Record<string, unknown>,
  opts: { visibility?: string | null } = {},
): Promise<PreparedWebhookEvent | null> {
  try {
    // Most organizations are on a plan without webhooks: no query at all.
    if (!planHasWebhooks(org.tier)) return null;
    const rows = await getWebhookEndpointsByOrg(env.DB, org.organizationId);
    const endpoints = ((rows.results ?? []) as unknown as EndpointRow[]).filter((ep) => subscribedTo(ep, event));
    if (endpoints.length === 0) return null;

    const conversationId = typeof data.conversation_id === "string" ? data.conversation_id : null;
    if (conversationId !== null) {
      let visibility = opts.visibility;
      if (visibility === undefined) {
        const conv = (await getConversationById(
          await dbFor(env, org.organizationId),
          conversationId,
          org.organizationId,
        )) as { visibility?: string | null } | null;
        if (!conv) return null;
        visibility = conv.visibility;
      }
      if ((visibility ?? "shared") === "private") return null;
    }

    return { event, data, endpoints: endpoints.map(({ id, url, secret }) => ({ id, url, secret })) };
  } catch (err) {
    console.error(`[webhooks] ${event} for ${org.organizationId} not prepared: ${message(err)}`);
    return null;
  }
}

/**
 * Write the event down, one delivery per endpoint, and — given a Defer —
 * send it now in the background. Without one (a cron), the deliveries are
 * due at once and the next sweep sends them. Never throws.
 */
export async function queueWebhookEvent(
  env: Env,
  prepared: PreparedWebhookEvent | null,
  defer?: Defer,
  at: Date = new Date(),
): Promise<void> {
  if (!prepared) return;
  try {
    const payload = JSON.stringify({ event: prepared.event, data: prepared.data, timestamp: at.toISOString() });
    const deliveries: OutgoingDelivery[] = prepared.endpoints.map((ep) => ({
      id: generateId("whd"),
      url: ep.url,
      secret: ep.secret,
      event: prepared.event,
      payload,
      attempts: 0,
    }));
    const due = sqliteTime(defer ? plusMinutes(at, BACKGROUND_LEASE_MINUTES) : at);
    await env.DB.batch(
      deliveries.map((d, i) =>
        env.DB.prepare(
          `INSERT INTO webhook_deliveries (id, webhook_endpoint_id, event, payload, next_attempt_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(d.id, prepared.endpoints[i].id, d.event, d.payload, due, sqliteTime(at)),
      ),
    );
    if (defer) defer(sendAll(env.DB, deliveries));
  } catch (err) {
    console.error(`[webhooks] ${prepared.event} not recorded: ${message(err)}`);
  }
}

/** prepareWebhookEvent, then queueWebhookEvent: the call after a write. Never throws. */
export async function emitWebhookEvent(
  env: Env,
  org: WebhookOrg,
  event: WebhookEvent,
  data: Record<string, unknown>,
  defer: Defer | undefined,
  opts: { visibility?: string | null } = {},
): Promise<void> {
  await queueWebhookEvent(env, await prepareWebhookEvent(env, org, event, data, opts), defer);
}

/**
 * The conversation an append that names none goes into: the organization's
 * default memory, created on first use. Creating it sends conversation.created,
 * as creating any other conversation does.
 */
export async function defaultConversationFor(env: Env, org: WebhookOrg, defer: Defer | undefined): Promise<string> {
  const { id, created } = await findOrCreateDefaultConversation(
    ...(await orgDatabaseArgs(env, org.organizationId)),
  );
  if (created) {
    await emitWebhookEvent(
      env,
      org,
      "conversation.created",
      { conversation_id: id, title: DEFAULT_CONVERSATION_TITLE },
      defer,
      { visibility: "shared" },
    );
  }
  return id;
}

async function sendAll(db: D1Database, deliveries: OutgoingDelivery[], clock: () => Date = () => new Date()) {
  await Promise.all(deliveries.map((d) => sendAndRecord(db, d, { retry: true, clock })));
}

async function sendAndRecord(
  db: D1Database,
  d: OutgoingDelivery,
  opts: { retry: boolean; clock: () => Date },
): Promise<AttemptOutcome> {
  const outcome = await post(d);
  try {
    await record(db, d, outcome, opts.clock(), opts.retry);
  } catch (err) {
    // Unrecorded, the delivery stays due and the sweep sends it again: a
    // possible duplicate, which X-Engram-Delivery lets the receiver drop.
    console.error(`[webhooks] delivery ${d.id} result not recorded: ${message(err)}`);
  }
  return outcome;
}

/** One attempt. Never throws, never follows a redirect, never reads the response. */
async function post(d: OutgoingDelivery): Promise<AttemptOutcome> {
  // The destination policy is applied again here, not only at registration
  // (engram#448): a row that predates the policy, or was edited by hand, must
  // not be grandfathered into a fetch from our egress. It cannot start
  // passing later, so it is not retried.
  const target = validateWebhookUrl(d.url);
  if (!target.ok) {
    console.warn(`[webhooks] delivery ${d.id} not sent: ${target.reason}`);
    return { ok: false, status: 0, error: `URL refused: ${target.reason}`, final: true };
  }
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        "X-Engram-Event": d.event,
        "X-Engram-Delivery": d.id,
        "X-Engram-Attempt": String(d.attempts + 1),
        "X-Engram-Signature": await signPayload(d.payload, d.secret),
      },
      body: d.payload,
      // A validated public URL must not be able to bounce the request
      // somewhere the validator never saw. A 3xx is a failed delivery.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_DELIVERY_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return { ok: true, status: response.status, error: null };
    if (response.status >= 300 && response.status < 400) {
      return { ok: false, status: response.status, error: `redirect not followed (HTTP ${response.status})` };
    }
    return { ok: false, status: response.status, error: `HTTP ${response.status}` };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const timedOut = name === "TimeoutError" || name === "AbortError";
    return {
      ok: false,
      status: 0,
      error: timedOut ? `timed out after ${WEBHOOK_DELIVERY_TIMEOUT_MS / 1000} s` : "could not connect",
    };
  }
}

/**
 * The outcome of an attempt. A delivery that is finished — delivered, or
 * given up on — keeps no payload: the log needs only what happened.
 */
async function record(db: D1Database, d: OutgoingDelivery, outcome: AttemptOutcome, now: Date, retry: boolean) {
  const attempts = d.attempts + 1;
  const giveUp = !outcome.ok && (!retry || outcome.final === true || attempts >= WEBHOOK_MAX_ATTEMPTS);
  const next = outcome.ok || giveUp ? null : sqliteTime(plusMinutes(now, WEBHOOK_RETRY_MINUTES[attempts - 1]));
  await db
    .prepare(
      `UPDATE webhook_deliveries
          SET attempts = ?, status_code = ?, last_error = ?, last_attempted_at = ?,
              delivered_at = ?, next_attempt_at = ?,
              payload = CASE WHEN ? THEN '' ELSE payload END
        WHERE id = ?`,
    )
    .bind(
      attempts,
      outcome.status,
      outcome.error,
      sqliteTime(now),
      outcome.ok ? sqliteTime(now) : null,
      next,
      next === null ? 1 : 0,
      d.id,
    )
    .run();
}

async function giveUp(db: D1Database, id: string, reason: string) {
  await db
    .prepare("UPDATE webhook_deliveries SET next_attempt_at = NULL, payload = '', last_error = ? WHERE id = ?")
    .bind(reason, id)
    .run();
}

interface DueRow {
  id: string;
  event: string;
  payload: string;
  attempts: number;
  url: string | null;
  secret: string | null;
  active: number | null;
  tier: string | null;
  org_deleted_at: string | null;
}

/**
 * The retry sweep, from the two-minute cron: send every delivery that is due,
 * a batch at a time. A batch is claimed in one statement — its next attempt
 * pushed past the lease — so two overlapping sweeps never send the same
 * delivery. A delivery whose endpoint was deleted, or whose organization was
 * deleted or no longer has a plan with webhooks, is given up unsent.
 */
export async function sendDueWebhookDeliveries(
  env: Env,
  clock: () => Date = () => new Date(),
): Promise<{ claimed: number; delivered: number; failed: number; given_up: number }> {
  const now = clock();
  const claimed = await env.DB.prepare(
    `UPDATE webhook_deliveries SET next_attempt_at = ?
      WHERE id IN (SELECT id FROM webhook_deliveries
                    WHERE next_attempt_at IS NOT NULL AND next_attempt_at <= ?
                    ORDER BY next_attempt_at
                    LIMIT ?)
      RETURNING id`,
  )
    .bind(sqliteTime(plusMinutes(now, SWEEP_LEASE_MINUTES)), sqliteTime(now), WEBHOOK_SWEEP_BATCH)
    .all<{ id: string }>();
  const ids = (claimed.results ?? []).map((r) => r.id);
  const stats = { claimed: ids.length, delivered: 0, failed: 0, given_up: 0 };
  if (ids.length === 0) return stats;

  const rows = await env.DB.prepare(
    `SELECT d.id, d.event, d.payload, d.attempts,
            e.url, e.secret, e.active, o.tier, o.deleted_at AS org_deleted_at
       FROM webhook_deliveries d
       LEFT JOIN webhook_endpoints e ON e.id = d.webhook_endpoint_id
       LEFT JOIN organizations o ON o.id = e.organization_id
      WHERE d.id IN (${ids.map(() => "?").join(", ")})`,
  )
    .bind(...ids)
    .all<DueRow>();

  const sendable: OutgoingDelivery[] = [];
  for (const row of rows.results ?? []) {
    const reason =
      !row.url || !row.secret || row.active !== 1
        ? "endpoint deleted"
        : !row.tier || row.org_deleted_at
          ? "organization deleted"
          : !planHasWebhooks(row.tier)
            ? "plan does not include webhooks"
            : null;
    if (reason) {
      await giveUp(env.DB, row.id, reason);
      stats.given_up++;
      continue;
    }
    sendable.push({
      id: row.id,
      url: row.url as string,
      secret: row.secret as string,
      event: row.event,
      payload: row.payload,
      attempts: row.attempts ?? 0,
    });
  }

  for (let i = 0; i < sendable.length; i += SWEEP_CONCURRENCY) {
    const outcomes = await Promise.all(
      sendable.slice(i, i + SWEEP_CONCURRENCY).map((d) => sendAndRecord(env.DB, d, { retry: true, clock })),
    );
    for (const o of outcomes) {
      if (o.ok) stats.delivered++;
      else stats.failed++;
    }
  }
  return stats;
}

/**
 * Send one `ping` to an endpoint now and say what happened (POST
 * /api/webhooks/:id/test). Logged like any delivery, never retried.
 */
export async function sendTestDelivery(
  env: Env,
  endpoint: { id: string; url: string; secret: string },
  clock: () => Date = () => new Date(),
): Promise<{ delivery_id: string; delivered: boolean; status_code: number | null; error: string | null }> {
  const at = clock();
  const d: OutgoingDelivery = {
    id: generateId("whd"),
    url: endpoint.url,
    secret: endpoint.secret,
    event: "ping",
    payload: JSON.stringify({ event: "ping", data: { webhook_id: endpoint.id }, timestamp: at.toISOString() }),
    attempts: 0,
  };
  await env.DB.prepare(
    `INSERT INTO webhook_deliveries (id, webhook_endpoint_id, event, payload, next_attempt_at, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`,
  )
    .bind(d.id, endpoint.id, d.event, d.payload, sqliteTime(at))
    .run();
  const outcome = await sendAndRecord(env.DB, d, { retry: false, clock });
  return {
    delivery_id: d.id,
    delivered: outcome.ok,
    status_code: outcome.status || null,
    error: outcome.error,
  };
}

export interface DeliveryLogEntry {
  id: string;
  event: string;
  status: "delivered" | "pending" | "failed";
  attempts: number;
  status_code: number | null;
  error: string | null;
  created_at: string;
  last_attempted_at: string | null;
  delivered_at: string | null;
  next_attempt_at: string | null;
}

/**
 * An endpoint's most recent deliveries, newest first (insertion order within
 * a second: ids are random). What happened, never what was sent.
 */
export async function listWebhookDeliveries(db: D1Database, endpointId: string, limit = 50): Promise<DeliveryLogEntry[]> {
  const rows = await db
    .prepare(
      `SELECT id, event, attempts, status_code, last_error, created_at,
              last_attempted_at, delivered_at, next_attempt_at
         FROM webhook_deliveries
        WHERE webhook_endpoint_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?`,
    )
    .bind(endpointId, limit)
    .all<{
      id: string;
      event: string;
      attempts: number | null;
      status_code: number | null;
      last_error: string | null;
      created_at: string;
      last_attempted_at: string | null;
      delivered_at: string | null;
      next_attempt_at: string | null;
    }>();
  return (rows.results ?? []).map((r) => ({
    id: r.id,
    event: r.event,
    status: r.delivered_at ? "delivered" : r.next_attempt_at ? "pending" : "failed",
    attempts: r.attempts ?? 0,
    status_code: r.status_code ?? null,
    error: r.last_error ?? null,
    created_at: r.created_at,
    last_attempted_at: r.last_attempted_at ?? null,
    delivered_at: r.delivered_at ?? null,
    next_attempt_at: r.next_attempt_at ?? null,
  }));
}

/**
 * Nightly: drop finished deliveries past the log window, a bounded batch at a
 * time. Deliveries still due are kept whatever their age.
 */
export async function pruneWebhookDeliveries(env: Env, now: Date = new Date()): Promise<number> {
  const cutoff = sqliteTime(new Date(now.getTime() - WEBHOOK_LOG_DAYS * 86_400_000));
  let total = 0;
  for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
    const res = await env.DB.prepare(
      `DELETE FROM webhook_deliveries WHERE id IN (
         SELECT id FROM webhook_deliveries
          WHERE created_at < ? AND next_attempt_at IS NULL
          LIMIT ?)`,
    )
      .bind(cutoff, PRUNE_BATCH)
      .run();
    const n = res.meta?.changes ?? 0;
    total += n;
    if (n < PRUNE_BATCH) break;
  }
  return total;
}

async function signPayload(payload: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
