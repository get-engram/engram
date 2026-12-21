import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { Miniflare } from "miniflare";
import { hashApiKey } from "@getengram/shared";
import app from "../index.js";
import {
  WEBHOOK_EVENTS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_MINUTES,
  pruneWebhookDeliveries,
  sendDueWebhookDeliveries,
} from "../services/webhooks.js";
import { enforceRetentionPolicies } from "../cron/retention-policy.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * Webhooks (engram#895), against real SQLite with the real migrations,
 * driven through the whole app: REST, the dashboard's save, and MCP tool
 * calls. Each write used to start its dispatch without awaiting it or
 * handing it to waitUntil, so the runtime dropped it with the response; no
 * test noticed, because each test awaited fireWebhooks itself.
 *
 * Here the request's ExecutionContext collects what is handed to waitUntil,
 * and nothing is awaited that the runtime would not wait for: a delivery is
 * on record before the response, its first attempt runs under waitUntil,
 * and the retry sweep is driven with an explicit clock.
 */

const WORKER = "https://mcp.example.test";
const HOOK = "https://hooks.example.com/engram";

/** What the receiver saw. */
interface Hit {
  url: string;
  headers: Record<string, string>;
  body: string;
  init: RequestInit;
}

/** Work handed to ctx.waitUntil, by the request that handed it. */
let background: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    background.push(p);
  },
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

/** Let everything handed to waitUntil finish, as the runtime would. */
async function settle() {
  while (background.length > 0) await Promise.allSettled(background.splice(0));
}

const sqlTime = (s: string) => new Date(`${s.replace(" ", "T")}Z`);
const minutesBetween = (a: string, b: string) => (sqlTime(b).getTime() - sqlTime(a).getTime()) / 60_000;
const sign = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest("hex");

interface DeliveryRow {
  id: string;
  webhook_endpoint_id: string;
  event: string;
  payload: string;
  status_code: number | null;
  attempts: number;
  last_attempted_at: string | null;
  delivered_at: string | null;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
}

describe("Webhooks (engram#895), against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;
  let hits: Hit[];
  let answer: (hit: Hit) => Response | Promise<Response>;
  let seq = 0;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "webhook-delivery" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    // Organizations are new per test; deliveries are global to the sweep.
    await db.batch(["webhook_deliveries", "webhook_endpoints"].map((t) => db.prepare(`DELETE FROM ${t}`)));
    background = [];
    hits = [];
    answer = () => new Response("ok", { status: 200 });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith("https://hooks.example.com/")) throw new Error(`unexpected request to ${url}`);
        const hit: Hit = {
          url,
          headers: { ...((init?.headers ?? {}) as Record<string, string>) },
          body: String(init?.body ?? ""),
          init: init ?? {},
        };
        hits.push(hit);
        return answer(hit);
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const env = () => createMockEnv(db) as unknown as Env;

  /** A new organization, with an owner key, a read-only key, and on Team a member's seat key. */
  async function seed(tier: string, extra: { retentionDays?: number } = {}) {
    const n = ++seq;
    const org = `org_wh${n}`;
    await db
      .prepare(
        "INSERT INTO organizations (id, name, email, tier, seat_limit, retention_policy_days) VALUES (?, 'Org', ?, ?, 5, ?)",
      )
      .bind(org, `owner${n}@example.test`, tier, extra.retentionDays ?? null)
      .run();
    const key = async (id: string, scopes: string, seat: string | null) => {
      const raw = `engram_sk_live_${id.padEnd(32, "x").slice(0, 32)}`;
      await db
        .prepare(
          "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, seat_id) VALUES (?, ?, ?, ?, 'Key', ?, ?)",
        )
        .bind(id, org, await hashApiKey(raw), raw.slice(0, 20), scopes, seat)
        .run();
      return raw;
    };
    const owner = await key(`own${n}`, "read,write,search,delete", null);
    const reader = await key(`rd${n}`, "read", null);
    let member: string | null = null;
    if (tier === "team") {
      await db
        .prepare(
          "INSERT INTO seats (id, organization_id, email, role, accepted_at) VALUES (?, ?, ?, 'member', datetime('now'))",
        )
        .bind(`seat${n}`, org, `member${n}@example.test`)
        .run();
      member = await key(`mem${n}`, "read,write,search,delete", `seat${n}`);
    }
    return { org, owner, reader, member };
  }

  async function call(method: string, path: string, key: string | null, body?: unknown) {
    const res = await app.fetch(
      new Request(`${WORKER}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env(),
      ctx,
    );
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  }

  /** A tools/call through /mcp, as an assistant makes it; its structuredContent. */
  async function tool(key: string, name: string, args: Record<string, unknown>) {
    const res = await app.fetch(
      new Request(`${WORKER}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      env(),
      ctx,
    );
    const text = await res.text();
    const data = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5)))
      .find((m) => m.id === 1);
    expect(data?.result?.isError, text).toBeFalsy();
    return data.result.structuredContent as Record<string, unknown>;
  }

  async function register(key: string, events: readonly string[] = WEBHOOK_EVENTS, url = HOOK) {
    const res = await call("POST", "/api/webhooks", key, { url, events });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json as { id: string; secret: string; events: string[] };
  }

  async function deliveries(): Promise<DeliveryRow[]> {
    return ((await db.prepare("SELECT * FROM webhook_deliveries ORDER BY created_at, rowid").all<DeliveryRow>()).results ??
      []) as DeliveryRow[];
  }

  const bodyOf = (hit: Hit) => JSON.parse(hit.body) as { event: string; data: Record<string, unknown>; timestamp: string };

  /** A clock stopped at a time stored in the database, plus some seconds. */
  const at = (stored: string, seconds = 0) => () => new Date(sqlTime(stored).getTime() + seconds * 1000);

  it("a save is on record before the response, sent under waitUntil, signed, and marked delivered", async () => {
    const { owner } = await seed("pro");
    const hook = await register(owner, ["conversation.created"]);
    // A receiver that takes a moment: a send nobody waits for would still be
    // in flight when the request's own work is done.
    answer = () => new Promise((resolve) => setTimeout(() => resolve(new Response("ok")), 25));

    const res = await call("POST", "/api/v1/conversations", owner, { title: "Trip plans" });
    expect(res.status).toBe(201);
    const conversationId = res.json.conversation_id as string;

    // Durable before the response: the request's work is in waitUntil, and
    // the delivery row exists whatever happens to that work.
    expect(background.length).toBeGreaterThan(0);
    const [queued] = await deliveries();
    expect(queued).toMatchObject({ webhook_endpoint_id: hook.id, event: "conversation.created", attempts: 0 });
    expect(queued.next_attempt_at).not.toBeNull();

    await settle();
    expect(hits).toHaveLength(1);
    const [hit] = hits;
    expect(hit.url).toBe(HOOK);
    expect(hit.init.method).toBe("POST");
    expect(hit.init.redirect).toBe("manual");
    expect(hit.init.signal).toBeInstanceOf(AbortSignal);
    expect(hit.headers).toMatchObject({
      "Content-Type": "application/json",
      "X-Engram-Event": "conversation.created",
      "X-Engram-Delivery": queued.id,
      "X-Engram-Attempt": "1",
    });
    expect(hit.headers["User-Agent"]).toMatch(/^Engram-Webhooks\//);
    expect(hit.headers["X-Engram-Signature"]).toBe(sign(hit.body, hook.secret));
    expect(bodyOf(hit)).toMatchObject({
      event: "conversation.created",
      data: { conversation_id: conversationId, title: "Trip plans" },
    });

    const [done] = await deliveries();
    expect(done).toMatchObject({ attempts: 1, status_code: 200, last_error: null, next_attempt_at: null, payload: "" });
    expect(done.delivered_at).not.toBeNull();
  });

  it("every write path sends its event: REST, the dashboard's save, and MCP", async () => {
    const { owner } = await seed("pro");
    const hook = await register(owner);
    const seen = async () => {
      await settle();
      const out = hits.map((h) => ({ event: h.headers["X-Engram-Event"], data: bodyOf(h).data }));
      hits = [];
      return out;
    };

    // The dashboard's save with no conversation: the default memory is
    // created by it, and that is announced too.
    const first = await call("POST", "/api/memories", owner, { text: "Prefers window seats" });
    expect(first.status).toBe(200);
    const memoryId = first.json.conversation_id as string;
    expect(await seen()).toEqual([
      { event: "conversation.created", data: { conversation_id: memoryId, title: "Memory" } },
      {
        event: "messages.appended",
        data: { conversation_id: memoryId, message_count: 1, message_ids: [first.json.message_id] },
      },
    ]);
    const again = await call("POST", "/api/memories", owner, { text: "Allergic to peanuts" });
    expect((await seen()).map((s) => s.event)).toEqual(["messages.appended"]);
    expect(again.json.conversation_id).toBe(memoryId);

    // REST: create, append, edit a message, delete it, delete the conversation.
    const created = await call("POST", "/api/v1/conversations", owner, { title: "Notes" });
    const conv = created.json.conversation_id as string;
    const appended = await call("POST", "/api/v1/messages", owner, {
      conversation_id: conv,
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
      ],
    });
    expect(appended.status).toBe(200);
    const [m1] = appended.json.message_ids as string[];
    expect((await call("PATCH", `/api/v1/conversations/${conv}/messages/${m1}`, owner, { content: "edited" })).status).toBe(200);
    expect((await call("DELETE", `/api/v1/conversations/${conv}/messages/${m1}`, owner)).status).toBe(200);
    expect((await call("DELETE", `/api/v1/conversations/${conv}`, owner)).status).toBe(200);
    expect(await seen()).toEqual([
      { event: "conversation.created", data: { conversation_id: conv, title: "Notes" } },
      {
        event: "messages.appended",
        data: { conversation_id: conv, message_count: 2, message_ids: appended.json.message_ids },
      },
      { event: "message.updated", data: { conversation_id: conv, message_id: m1 } },
      { event: "message.deleted", data: { conversation_id: conv, message_id: m1 } },
      { event: "conversation.deleted", data: { conversation_id: conv } },
    ]);

    // MCP, as an assistant calls it.
    const made = await tool(owner, "create_conversation", { title: "From an assistant" });
    const mcpConv = made.conversation_id as string;
    const saved = await tool(owner, "append_messages", {
      conversation_id: mcpConv,
      messages: [{ role: "user", content: "remember this" }],
    });
    await tool(owner, "delete_conversation", { conversation_id: mcpConv });
    expect(await seen()).toEqual([
      { event: "conversation.created", data: { conversation_id: mcpConv, title: "From an assistant" } },
      {
        event: "messages.appended",
        data: { conversation_id: mcpConv, message_count: 1, message_ids: saved.message_ids },
      },
      { event: "conversation.deleted", data: { conversation_id: mcpConv } },
    ]);

    // Every one of them was signed with this endpoint's secret.
    const rows = await deliveries();
    expect(rows.every((r) => r.webhook_endpoint_id === hook.id && r.delivered_at !== null)).toBe(true);
  });

  it("an endpoint hears only the events it subscribed to", async () => {
    const { owner } = await seed("pro");
    await register(owner, ["conversation.deleted"]);
    const conv = (await call("POST", "/api/v1/conversations", owner, { title: "x" })).json.conversation_id as string;
    await call("POST", "/api/v1/messages", owner, { conversation_id: conv, messages: [{ role: "user", content: "hi" }] });
    await settle();
    expect(await deliveries()).toEqual([]);
    await call("DELETE", `/api/v1/conversations/${conv}`, owner);
    await settle();
    expect(hits.map((h) => h.headers["X-Engram-Event"])).toEqual(["conversation.deleted"]);
  });

  it("a private conversation never produces an event, whoever writes to it", async () => {
    const { owner, member } = await seed("team");
    await register(owner);

    // A member's private conversation: created, saved to, edited, emptied, deleted.
    const conv = (await call("POST", "/api/v1/conversations", member, { title: "Personal", visibility: "private" }))
      .json.conversation_id as string;
    const appended = await call("POST", "/api/v1/messages", member!, {
      conversation_id: conv,
      messages: [{ role: "user", content: "just for me" }],
    });
    const [m] = appended.json.message_ids as string[];
    await call("PATCH", `/api/v1/conversations/${conv}/messages/${m}`, member, { content: "still just for me" });
    await call("DELETE", `/api/v1/conversations/${conv}/messages/${m}`, member);
    expect((await call("DELETE", `/api/v1/conversations/${conv}`, member)).status).toBe(200);
    // The owner's own private one, through MCP.
    const own = await tool(owner, "create_conversation", { title: "Owner only", visibility: "private" });
    await tool(owner, "append_messages", {
      conversation_id: own.conversation_id,
      messages: [{ role: "user", content: "x" }],
    });
    await tool(owner, "delete_conversation", { conversation_id: own.conversation_id });
    await settle();
    expect(await deliveries()).toEqual([]);
    expect(hits).toEqual([]);

    // A member's shared conversation is the organization's, and is sent.
    const shared = (await call("POST", "/api/v1/conversations", member, { title: "For the team" })).json
      .conversation_id as string;
    await settle();
    expect(hits.map((h) => bodyOf(h).data)).toEqual([{ conversation_id: shared, title: "For the team" }]);
  });

  it("a first attempt the runtime cut short is sent by the sweep, under the same delivery id", async () => {
    const { owner } = await seed("pro");
    await register(owner, ["conversation.created"]);
    // The receiver never answers the first attempt, and nothing is recorded:
    // what the runtime stopping the request mid-attempt leaves behind.
    answer = () => new Promise<Response>(() => {});
    await call("POST", "/api/v1/conversations", owner, { title: "x" });
    background = [];
    const [stuck] = await deliveries();
    expect(stuck.attempts).toBe(0);
    // Leased to that first attempt for two minutes: a sweep in the meantime
    // must not send it a second time while it may still be under way.
    expect(minutesBetween(stuck.created_at, stuck.next_attempt_at!)).toBe(2);
    expect((await sendDueWebhookDeliveries(env(), at(stuck.created_at, 60))).claimed).toBe(0);

    answer = () => new Response(null, { status: 204 });
    // Leased to the first attempt until then: the sweep leaves it alone.
    expect((await sendDueWebhookDeliveries(env(), at(stuck.next_attempt_at!, -1))).claimed).toBe(0);
    expect(await sendDueWebhookDeliveries(env(), at(stuck.next_attempt_at!, 1))).toEqual({
      claimed: 1,
      delivered: 1,
      failed: 0,
      given_up: 0,
    });
    expect(hits).toHaveLength(2);
    expect(hits[1].headers["X-Engram-Delivery"]).toBe(stuck.id);
    expect(hits[1].headers["X-Engram-Attempt"]).toBe("1");
    expect(hits[1].body).toBe(hits[0].body);
    const [done] = await deliveries();
    expect(done).toMatchObject({ attempts: 1, status_code: 204, next_attempt_at: null, payload: "" });
  });

  it(`a failing receiver is retried on the schedule, then given up after ${WEBHOOK_MAX_ATTEMPTS} attempts`, async () => {
    const { owner } = await seed("pro");
    const hook = await register(owner, ["conversation.created"]);
    answer = () => new Response("down", { status: 503 });
    await call("POST", "/api/v1/conversations", owner, { title: "x" });
    await settle();

    let [row] = await deliveries();
    expect(row).toMatchObject({ attempts: 1, status_code: 503, last_error: "HTTP 503", delivered_at: null });
    const gaps: number[] = [];
    while (row.next_attempt_at !== null) {
      gaps.push(minutesBetween(row.last_attempted_at!, row.next_attempt_at));
      // Not due yet: untouched.
      expect((await sendDueWebhookDeliveries(env(), at(row.next_attempt_at, -30))).claimed).toBe(0);
      await sendDueWebhookDeliveries(env(), at(row.next_attempt_at));
      [row] = await deliveries();
    }
    expect(gaps).toEqual([...WEBHOOK_RETRY_MINUTES]);
    expect(row).toMatchObject({
      attempts: WEBHOOK_MAX_ATTEMPTS,
      status_code: 503,
      last_error: "HTTP 503",
      delivered_at: null,
      next_attempt_at: null,
      payload: "",
    });
    expect(hits.map((h) => h.headers["X-Engram-Attempt"])).toEqual(
      Array.from({ length: WEBHOOK_MAX_ATTEMPTS }, (_, i) => String(i + 1)),
    );
    expect(new Set(hits.map((h) => h.headers["X-Engram-Delivery"]))).toEqual(new Set([row.id]));
    expect(hits.every((h) => h.headers["X-Engram-Signature"] === sign(h.body, hook.secret))).toBe(true);

    const log = await call("GET", `/api/webhooks/${hook.id}/deliveries`, owner);
    expect(log.json.deliveries).toEqual([
      expect.objectContaining({ id: row.id, status: "failed", attempts: WEBHOOK_MAX_ATTEMPTS, error: "HTTP 503" }),
    ]);
  });

  it("a receiver that comes back gets the delivery on the next try", async () => {
    const { owner } = await seed("pro");
    await register(owner, ["conversation.created"]);
    answer = () => new Response(null, { status: 500 });
    await call("POST", "/api/v1/conversations", owner, { title: "x" });
    await settle();
    let [row] = await deliveries();
    answer = () => new Response("ok");
    await sendDueWebhookDeliveries(env(), at(row.next_attempt_at!));
    [row] = await deliveries();
    expect(row).toMatchObject({ attempts: 2, status_code: 200, last_error: null, next_attempt_at: null, payload: "" });
    expect(row.delivered_at).not.toBeNull();
  });

  it("does not follow a redirect, and records a timeout, as failed attempts to retry", async () => {
    const { owner } = await seed("pro");
    await register(owner, ["conversation.created"]);
    answer = () => new Response(null, { status: 302, headers: { location: "https://10.0.0.1/" } });
    await call("POST", "/api/v1/conversations", owner, { title: "a" });
    await settle();
    answer = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    await call("POST", "/api/v1/conversations", owner, { title: "b" });
    await settle();
    const rows = await deliveries();
    expect(rows.map((r) => [r.status_code, r.last_error, r.attempts])).toEqual([
      [302, "redirect not followed (HTTP 302)", 1],
      [0, "timed out after 10 s", 1],
    ]);
    expect(rows.every((r) => r.next_attempt_at !== null && r.payload !== "")).toBe(true);
    expect(hits).toHaveLength(2);
  });

  it("never fetches a stored URL that fails the destination policy, and gives it up at once", async () => {
    const { org, owner } = await seed("pro");
    // A row written before the policy existed, or edited by hand.
    await db
      .prepare("INSERT INTO webhook_endpoints (id, organization_id, url, events, secret) VALUES ('whk_legacy', ?, ?, ?, 'whsec_x')")
      .bind(org, "http://10.0.0.1/hook", JSON.stringify(["conversation.created"]))
      .run();
    await call("POST", "/api/v1/conversations", owner, { title: "x" });
    await settle();
    expect(hits).toEqual([]);
    const [row] = await deliveries();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toMatch(/^URL refused: /);
    expect(row.next_attempt_at).toBeNull();
    expect(row.payload).toBe("");
  });

  it("after a downgrade nothing is queued or sent, and the owner can still see and delete the endpoint", async () => {
    const { org, owner } = await seed("pro");
    const hook = await register(owner, ["conversation.created"]);
    answer = () => new Response(null, { status: 503 });
    await call("POST", "/api/v1/conversations", owner, { title: "before" });
    await settle();
    const [pending] = await deliveries();
    expect(pending.next_attempt_at).not.toBeNull();

    await db.prepare("UPDATE organizations SET tier = 'free' WHERE id = ?").bind(org).run();
    await call("POST", "/api/v1/conversations", owner, { title: "after" });
    await settle();
    expect(await deliveries()).toHaveLength(1);

    answer = () => new Response("ok");
    expect(await sendDueWebhookDeliveries(env(), at(pending.next_attempt_at!))).toMatchObject({ given_up: 1 });
    expect(hits).toHaveLength(1);
    const [given] = await deliveries();
    expect(given).toMatchObject({ next_attempt_at: null, payload: "", last_error: "plan does not include webhooks" });

    const list = await call("GET", "/api/webhooks", owner);
    expect(list.status).toBe(200);
    expect((list.json.webhooks as { id: string }[]).map((w) => w.id)).toEqual([hook.id]);
    expect((await call("GET", `/api/webhooks/${hook.id}/deliveries`, owner)).status).toBe(200);
    for (const [method, path, body] of [
      ["POST", "/api/webhooks", { url: HOOK, events: ["conversation.created"] }],
      ["POST", `/api/webhooks/${hook.id}/test`, undefined],
    ] as const) {
      const refused = await call(method, path, owner, body);
      expect(refused.status).toBe(403);
      expect(refused.json).toMatchObject({ error: "feature_not_available", tier: "free" });
    }
    expect(await call("DELETE", `/api/webhooks/${hook.id}`, owner)).toEqual({ status: 200, json: { removed: true } });
    expect((await call("GET", "/api/webhooks", owner)).json).toEqual({ webhooks: [] });
  });

  it("deleting an endpoint gives up what was still due to it", async () => {
    const { owner } = await seed("pro");
    const hook = await register(owner, ["conversation.created"]);
    answer = () => new Response(null, { status: 503 });
    await call("POST", "/api/v1/conversations", owner, { title: "x" });
    await settle();
    const [pending] = await deliveries();
    expect((await call("DELETE", `/api/webhooks/${hook.id}`, owner)).status).toBe(200);
    expect((await call("DELETE", `/api/webhooks/${hook.id}`, owner)).status).toBe(404);
    expect(await sendDueWebhookDeliveries(env(), at(pending.next_attempt_at!))).toMatchObject({ given_up: 1 });
    expect(hits).toHaveLength(1);
    expect((await deliveries())[0]).toMatchObject({ next_attempt_at: null, last_error: "endpoint deleted" });
  });

  it("a test ping is sent now, signed, reported, logged, and never retried", async () => {
    const { owner } = await seed("pro");
    const hook = await register(owner, ["messages.appended"]);
    const ok = await call("POST", `/api/webhooks/${hook.id}/test`, owner);
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ delivered: true, status_code: 200, error: null });
    expect(hits[0].headers["X-Engram-Event"]).toBe("ping");
    expect(hits[0].headers["X-Engram-Signature"]).toBe(sign(hits[0].body, hook.secret));
    expect(bodyOf(hits[0])).toMatchObject({ event: "ping", data: { webhook_id: hook.id } });

    answer = () => new Response(null, { status: 500 });
    const bad = await call("POST", `/api/webhooks/${hook.id}/test`, owner);
    expect(bad.json).toMatchObject({ delivered: false, status_code: 500, error: "HTTP 500" });

    const log = await call("GET", `/api/webhooks/${hook.id}/deliveries`, owner);
    const entries = log.json.deliveries as Record<string, unknown>[];
    expect(entries.map((e) => [e.id, e.event, e.status, e.status_code])).toEqual([
      [bad.json.delivery_id, "ping", "failed", 500],
      [ok.json.delivery_id, "ping", "delivered", 200],
    ]);
    // What happened, never what was sent or the secret it was signed with.
    for (const e of entries) {
      expect(Object.keys(e).sort()).toEqual(
        [
          "attempts",
          "created_at",
          "delivered_at",
          "error",
          "event",
          "id",
          "last_attempted_at",
          "next_attempt_at",
          "status",
          "status_code",
        ].sort(),
      );
    }
    expect(await sendDueWebhookDeliveries(env(), () => new Date(Date.now() + 86_400_000))).toMatchObject({ claimed: 0 });
  });

  it("the routes are the owner's, with write, for their own endpoints only", async () => {
    const team = await seed("team");
    const other = await seed("pro");
    const hook = await register(team.owner);
    const paths = [
      ["GET", "/api/webhooks"],
      ["GET", `/api/webhooks/${hook.id}/deliveries`],
      ["POST", `/api/webhooks/${hook.id}/test`],
      ["DELETE", `/api/webhooks/${hook.id}`],
    ] as const;
    for (const [method, path] of paths) {
      const member = await call(method, path, team.member);
      expect(member.status, `${method} ${path} member`).toBe(403);
      expect(member.json).toMatchObject({ error: "forbidden" });
      expect((await call(method, path, team.reader)).status, `${method} ${path} read-only`).toBe(403);
    }
    for (const [method, path] of paths.slice(1)) {
      expect((await call(method, path, other.owner)).status, `${method} ${path} other org`).toBe(404);
    }
    expect(hits).toEqual([]);
    expect((await call("GET", "/api/webhooks", team.owner)).json.webhooks).toHaveLength(1);
  });

  it("two sweeps running at once never send the same delivery twice", async () => {
    const { owner } = await seed("pro");
    await register(owner, ["conversation.created"]);
    answer = () => new Response(null, { status: 503 });
    for (let i = 0; i < 6; i++) await call("POST", "/api/v1/conversations", owner, { title: `c${i}` });
    await settle();
    hits = [];
    answer = () => new Response("ok");
    const latest = (await deliveries()).map((r) => r.next_attempt_at!).sort().at(-1)!;
    const [a, b] = await Promise.all([
      sendDueWebhookDeliveries(env(), at(latest)),
      sendDueWebhookDeliveries(env(), at(latest)),
    ]);
    expect(a.claimed + b.claimed).toBe(6);
    expect(hits).toHaveLength(6);
    expect(new Set(hits.map((h) => h.headers["X-Engram-Delivery"])).size).toBe(6);
  });

  it("the retention cron announces what it deletes, with the reason, except private conversations", async () => {
    const { org, owner } = await seed("enterprise", { retentionDays: 30 });
    await register(owner, ["conversation.deleted"]);
    const shared = (await call("POST", "/api/v1/conversations", owner, { title: "old" })).json.conversation_id as string;
    const priv = (await call("POST", "/api/v1/conversations", owner, { title: "old, private", visibility: "private" }))
      .json.conversation_id as string;
    await db
      .prepare("UPDATE conversations SET updated_at = datetime('now', '-90 days') WHERE organization_id = ?")
      .bind(org)
      .run();
    await settle();

    expect(await enforceRetentionPolicies(env())).toBe(2);
    expect(hits).toEqual([]);
    const rows = await deliveries();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload).data).toEqual({ conversation_id: shared, reason: "retention_policy" });
    // Due at once: there is no response for a cron's own attempt to outlive.
    expect(await sendDueWebhookDeliveries(env(), at(rows[0].next_attempt_at!))).toMatchObject({ delivered: 1 });
    expect(hits.map((h) => bodyOf(h).data)).toEqual([{ conversation_id: shared, reason: "retention_policy" }]);
    expect(hits.some((h) => h.body.includes(priv))).toBe(false);
  });

  it("the nightly prune drops finished deliveries past 30 days and keeps the rest", async () => {
    const { org } = await seed("pro");
    await db
      .prepare("INSERT INTO webhook_endpoints (id, organization_id, url, events, secret) VALUES ('whk_p', ?, ?, '[]', 's')")
      .bind(org, HOOK)
      .run();
    const now = new Date("2026-06-30T12:00:00Z");
    const row = (id: string, created: string, next: string | null) =>
      db
        .prepare(
          "INSERT INTO webhook_deliveries (id, webhook_endpoint_id, event, payload, next_attempt_at, created_at) VALUES (?, 'whk_p', 'ping', '', ?, ?)",
        )
        .bind(id, next, created)
        .run();
    await row("whd_old_done", "2026-05-01 00:00:00", null);
    await row("whd_old_due", "2026-05-01 00:00:00", "2026-06-30 12:05:00");
    await row("whd_new_done", "2026-06-20 00:00:00", null);
    expect(await pruneWebhookDeliveries(env(), now)).toBe(1);
    expect((await deliveries()).map((r) => r.id).sort()).toEqual(["whd_new_done", "whd_old_due"]);
  });
});
