import { Hono } from "hono";
import { z } from "zod";
import {
  listConversations as dbListConversations,
  countConversations as dbCountConversations,
  getOrgConversationCount,

  listMessageRevisions,
  getMessageById,
  getConversationById,
} from "@getengram/db";
import {
  callerTags,
  createConversationDedup,
  getConversation,
  deleteConversation,
  appendMessages,
  updateMessage,
  deleteMessage,
} from "../services/conversation.js";
import { canModifyConversation } from "../services/spaces.js";
import {
  checkConversationLimit,
  checkAndTrackSearch,
  reserveAppend,
  releaseAppendCharges,
  IndexingQuotaError,
} from "../services/tier.js";
import { isWeakPage, searchConversations, WEAK_PAGE_NOTICE } from "../services/search.js";
import {
  loadPrivacy,
  PRIVACY_BODIES_NOTICE,
  PRIVACY_CROSS_CONVERSATION_NOTICE, stripBodyFields } from "../services/privacy.js";
import { defaultConversationFor, emitWebhookEvent, prepareWebhookEvent, queueWebhookEvent } from "../services/webhooks.js";
import { deferFor } from "../services/background.js";
import { audit } from "../services/audit.js";
import { loadContent } from "../services/content-store.js";
import { hasScope, type Scope } from "../mcp/scopes.js";
import { usageMeter } from "../mcp/usage-messaging.js";
import {
  MAX_MESSAGES_PER_APPEND,
  MAX_MESSAGE_METADATA_CHARS,
  MAX_SEARCH_QUERY_CHARS,
} from "@getengram/shared";
import type { Env, AuthContext } from "../types.js";
import type { Context } from "hono";
import { dbFor, orgDatabases } from "../services/shards.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

/**
 * Public REST API (engram#287) — the pricing page promises "MCP + REST
 * API", so the six MCP memory tools are mirrored here 1:1 for callers
 * that can't (or don't want to) drive the MCP protocol: backends, cron
 * jobs, curl. Same services, same scope checks, same storage/monthly
 * gates, same privacy settings, same audit + webhooks — different
 * transport. Versioned under /api/v1 so the shape can evolve without
 * breaking the account-management routes that live at /api/*.
 */
export const v1 = new Hono<HonoEnv>();

function scopeError(c: Context<HonoEnv>, scope: Scope) {
  return c.json(
    {
      error: "insufficient_scope",
      required: scope,
      message: `This API key does not have the '${scope}' permission. Create a key with this scope at getengram.app/dashboard.`,
    },
    403,
  );
}

// ---------------------------------------------------------------------------
// POST /api/v1/conversations — mirror of create_conversation
// ---------------------------------------------------------------------------

const createConversationSchema = z.object({
  title: z.string().optional(),
  agent_id: z.string().optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  visibility: z.enum(["shared", "private"]).optional(),
});

v1.post("/conversations", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "write")) return scopeError(c, "write");

  const parsed = createConversationSchema.safeParse(
    await c.req.json().catch(() => ({})),
  );
  if (!parsed.success) {
    return c.json({ error: "invalid_body", details: z.flattenError(parsed.error) }, 400);
  }

  const countResult = await getOrgConversationCount(c.env.DB, auth.organizationId);
  const tierCheck = checkConversationLimit(auth.tier, countResult?.count ?? 0);
  if (!tierCheck.allowed) {
    return c.json(
      {
        error: tierCheck.error,
        limit: tierCheck.limit,
        used: tierCheck.used,
        tier: tierCheck.tier,
        upgrade_url: "https://getengram.app/pricing",
      },
      402,
    );
  }

  const where = await orgDatabases(c.env, auth.organizationId);
  const created = await createConversationDedup(
    where.data,
    auth.organizationId,
    parsed.data.title,
    parsed.data.agent_id,
    // Never the tag that marks the default Memory: only the server sets it.
    callerTags(parsed.data.tags),
    parsed.data.metadata as Record<string, unknown>,
    { seatId: auth.seatId, visibility: parsed.data.visibility },
    where.main,
  );
  if (created.existing) {
    // Idempotent import (engram#254): fingerprint matched — no new row.
    return c.json(
      { conversation_id: created.id, existing: true, message_count: created.message_count },
      200,
    );
  }

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "conversation.create", "conversation", created.id, {
    source: "rest",
  });
  await emitWebhookEvent(
    c.env,
    auth,
    "conversation.created",
    { conversation_id: created.id, title: parsed.data.title ?? null },
    deferFor(c),
    { visibility: parsed.data.visibility ?? "shared" },
  );

  return c.json({ conversation_id: created.id }, 201);
});

// ---------------------------------------------------------------------------
// GET /api/v1/conversations — mirror of list_conversations
// ---------------------------------------------------------------------------

v1.get("/conversations", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "read")) return scopeError(c, "read");

  const privacy = await loadPrivacy(c.env.DB, auth.organizationId);
  if (!privacy.canReadCrossConversation) {
    return c.json({ conversations: [], total: 0, privacy_notice: PRIVACY_CROSS_CONVERSATION_NOTICE });
  }

  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? "20") || 20, 1), 100);
  const offset = Math.max(Number(c.req.query("offset") ?? "0") || 0, 0);
  const sortParam = c.req.query("sort");
  const sort = (["created_at", "updated_at", "message_count"] as const).find(
    (s) => s === sortParam,
  ) ?? "updated_at";
  const order = c.req.query("order") === "asc" ? "asc" : "desc";
  const tagsParam = c.req.query("tags");

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "conversation.list", undefined, undefined, {
    source: "rest",
  });

  const filter = {
    agentId: c.req.query("agent_id") || undefined,
    tags: tagsParam ? tagsParam.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
    viewerSeatId: auth.seatId ?? null,
    filterVisibility: true,
  };
  // The page and its count share one WHERE clause (engram#540): `total` is
  // the number of conversations the filters match, not the page size.
  // The account's own database (engram#394).
  const data = await dbFor(c.env, auth.organizationId);
  const [result, counted] = await Promise.all([
    dbListConversations(data, auth.organizationId, { limit, offset, sort, order, ...filter }),
    dbCountConversations(data, auth.organizationId, filter),
  ]);

  const conversations = (result.results as Array<Record<string, unknown>>).map(
    ({ organization_id: _o, ...conv }) => ({
      ...conv,
      tags: JSON.parse((conv.tags as string) || "[]"),
      metadata: JSON.parse((conv.metadata as string) || "{}"),
      // Whether this caller may delete it or change its messages and files:
      // a Team member only what their seat started (canModifyConversation).
      can_modify: canModifyConversation(auth, conv),
    }),
  );

  return c.json({ conversations, total: counted?.count ?? conversations.length, limit, offset });
});

// ---------------------------------------------------------------------------
// GET /api/v1/conversations/:id — mirror of get_conversation
// ---------------------------------------------------------------------------

v1.get("/conversations/:id", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "read")) return scopeError(c, "read");

  const conversationId = c.req.param("id");
  const messageLimit = Math.min(
    Math.max(Number(c.req.query("message_limit") ?? "100") || 100, 1),
    500,
  );
  const messageOffset = Math.max(Number(c.req.query("message_offset") ?? "0") || 0, 0);

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "conversation.read", "conversation", conversationId, {
    source: "rest",
  });

  const result = await getConversation(
    c.env,
    auth,
    conversationId,
    messageLimit,
    messageOffset,
  );
  if (!result) return c.json({ error: "conversation_not_found" }, 404);

  // Strip internal fields and honor the org's privacy setting, exactly
  // like the MCP tool. can_modify is what the list says of it too.
  const { organization_id: _o, ...projected } = result.conversation;
  const conversation = { ...projected, can_modify: result.canModify };
  const privacy = await loadPrivacy(c.env.DB, auth.organizationId);
  const messages = result.messages.map((m) => {
    const {
      organization_id: _mo,
      content_encoding: _enc,
      content,
      ...rest
    } = m as typeof m & {
      organization_id?: string;
      content_encoding?: string;
      content?: string;
    };
    return privacy.canReadBodies ? { ...rest, content } : { ...rest, body_hidden: true };
  });

  return c.json(
    privacy.canReadBodies
      ? { conversation, messages }
      : { conversation, messages, privacy_notice: PRIVACY_BODIES_NOTICE },
  );
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/conversations/:id — mirror of delete_conversation
// ---------------------------------------------------------------------------

v1.delete("/conversations/:id", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "delete")) return scopeError(c, "delete");

  const conversationId = c.req.param("id");
  // Decided while the conversation still exists: a private one sends nothing
  // (engram#895). Only read: a refused delete leaves no trace.
  const event = await prepareWebhookEvent(c.env, auth, "conversation.deleted", { conversation_id: conversationId });
  // A conversation another seat started throws the 403
  // not_conversation_creator before anything is deleted.
  const deleted = await deleteConversation(c.env, auth.organizationId, conversationId, auth);
  if (!deleted) return c.json({ error: "conversation_not_found" }, 404);

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "conversation.delete", "conversation", conversationId, {
    source: "rest",
  });
  await queueWebhookEvent(c.env, event, deferFor(c));
  return c.json({ deleted: true });
});

// ---------------------------------------------------------------------------
// POST /api/v1/messages — mirror of append_messages
// ---------------------------------------------------------------------------

const appendSchema = z.object({
  conversation_id: z.string().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant", "system", "tool"]),
        // Content is truncated server-side (see appendMessages), not rejected,
        // so a large single message never wedges CLI sync. Metadata is capped.
        content: z.string(),
        tool_call_id: z.string().optional(),
        tool_name: z.string().optional(),
        metadata: z
          .record(z.string(), z.unknown())
          .refine((m) => JSON.stringify(m).length <= MAX_MESSAGE_METADATA_CHARS, {
            message: `metadata exceeds ${MAX_MESSAGE_METADATA_CHARS} serialized characters`,
          })
          .optional(),
      }),
    )
    .min(1)
    .max(MAX_MESSAGES_PER_APPEND),
});

v1.post("/messages", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "write")) return scopeError(c, "write");

  const parsed = appendSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: "invalid_body", details: z.flattenError(parsed.error) }, 400);
  }

  // Every gate, in order (engram#591): lifetime storage (402), the month's
  // message budget, then the indexing budget (429). A refusal has already
  // given back what the gates before it took.
  const reserved = await reserveAppend(
    c.env.DB,
    auth.organizationId,
    auth.tier,
    parsed.data.messages,
  );
  if (!reserved.allowed) {
    const check = reserved.check;
    return c.json(
      {
        error: check.error,
        limit: check.limit,
        used: check.used,
        tier: check.tier,
        upgrade_url: "https://getengram.app/pricing",
      },
      reserved.gate === "storage" ? 402 : 429,
    );
  }
  const { storage: storageCheck, messages: tierCheck } = reserved;

  let conversationId: string;
  let messages;
  try {
    conversationId =
      parsed.data.conversation_id ?? (await defaultConversationFor(c.env, auth, deferFor(c)));
    // `auth` as the viewer: another seat's private conversation is refused
    // as not-found here too, as on the MCP tool (engram#264).
    messages = await appendMessages(
      c.env,
      auth.organizationId,
      conversationId,
      parsed.data.messages.map((m) => ({
        ...m,
        metadata: m.metadata as Record<string, unknown>,
      })),
      undefined,
      auth,
    );
  } catch (err) {
    // Nothing was stored (appendMessages throws only before it commits):
    // give back every charge (engram#591).
    await releaseAppendCharges(c.env.DB, auth.organizationId, reserved.charges);
    throw err;
  }

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "messages.append", "conversation", conversationId, {
    count: messages.length,
    source: "rest",
  });
  await emitWebhookEvent(
    c.env,
    auth,
    "messages.appended",
    { conversation_id: conversationId, message_count: messages.length, message_ids: messages.map((m) => m.id) },
    deferFor(c),
  );

  const meter = usageMeter(tierCheck.used, tierCheck.limit);
  const storageMeter = usageMeter(storageCheck.used, storageCheck.limit);

  return c.json({
    conversation_id: conversationId,
    appended: messages.length,
    message_ids: messages.map((m) => m.id),
    ...(meter ? { usage: meter } : {}),
    ...(storageMeter ? { storage: storageMeter } : {}),
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/conversations/:id/messages/:messageId — update a message
// in place (REST-first, no MCP mirror yet — requested by the community
// Obsidian plugin). Same bound + redaction pipeline as append; the affected
// search-index window is rebuilt so recall matches what's stored, and that
// rebuild is charged to the indexing budget before anything is written
// (429 when exhausted — engram#445).
// ---------------------------------------------------------------------------

const updateMessageSchema = z.object({
  content: z.string().min(1).max(1_000_000),
});

v1.patch("/conversations/:id/messages/:messageId", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "write")) return scopeError(c, "write");

  const conversationId = c.req.param("id");
  const messageId = c.req.param("messageId");
  const parsed = updateMessageSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { error: "invalid_request", message: "content (non-empty string) is required" },
      400,
    );
  }

  let updated;
  try {
    updated = await updateMessage(
      c.env,
      auth.organizationId,
      conversationId,
      messageId,
      parsed.data.content,
      auth,
    );
  } catch (err) {
    if (err instanceof IndexingQuotaError) {
      return c.json(
        {
          error: err.result.error,
          limit: err.result.limit,
          used: err.result.used,
          tier: err.result.tier,
          upgrade_url: "https://getengram.app/pricing",
        },
        429,
      );
    }
    throw err;
  }
  if (!updated) {
    return c.json({ error: "not_found", message: "Conversation or message not found" }, 404);
  }

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "message.update", "message", messageId, {
    conversation_id: conversationId,
  });
  await emitWebhookEvent(
    c.env,
    auth,
    "message.updated",
    { conversation_id: conversationId, message_id: messageId },
    deferFor(c),
  );

  return c.json({
    updated: true,
    message: {
      id: updated.id,
      conversation_id: updated.conversation_id,
      role: updated.role,
      content: updated.content,
      sequence: updated.sequence,
    },
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/conversations/:id/messages/:messageId/revisions — edit history
//
// Every superseded body of a message, oldest first, alongside the one in
// force. Editing used to overwrite in place and destroy the previous wording
// (migration 0041); storing it is only half the fix — this is how you read it
// back and answer "what did this actually say before someone changed it?".
//
// Bodies are message content, so the org's privacy setting governs them
// exactly as it governs get_conversation: with "share full message bodies"
// off, callers get the revision metadata (when it changed, which revision)
// and no text.
// ---------------------------------------------------------------------------
v1.get("/conversations/:id/messages/:messageId/revisions", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "read")) return scopeError(c, "read");

  const conversationId = c.req.param("id");
  const messageId = c.req.param("messageId");
  const orgDb = await dbFor(c.env, auth.organizationId);

  // Org-scoped, and the message must really live in this conversation —
  // otherwise history is a way to read across conversations by id.
  const conv = await getConversationById(orgDb, conversationId, auth.organizationId);
  if (!conv) {
    return c.json(
      { error: "conversation_not_found", message: "No conversation with that id exists in this account." },
      404,
    );
  }
  const msg = (await getMessageById(orgDb, messageId, auth.organizationId)) as
    | (Record<string, unknown> & { conversation_id: string })
    | null;
  if (!msg || msg.conversation_id !== conversationId) {
    return c.json(
      { error: "message_not_found", message: "No message with that id exists in this conversation." },
      404,
    );
  }

  const privacy = await loadPrivacy(c.env.DB, auth.organizationId);
  const rows = await listMessageRevisions(orgDb, messageId, auth.organizationId);

  const revisions = await Promise.all(
    (rows.results ?? []).map(async (r) => ({
      revision: r.revision,
      replaced_at: r.replaced_at,
      ...(privacy.canReadBodies
        ? {
            content: await loadContent(c.env, {
              id: r.id,
              content: r.content,
              content_encoding: r.content_encoding,
            }),
          }
        : { body_hidden: true as const }),
    })),
  );

  return c.json({
    message_id: messageId,
    conversation_id: conversationId,
    current: privacy.canReadBodies
      ? {
          content: await loadContent(c.env, {
            id: messageId,
            content: (msg.content as string) ?? "",
            content_encoding: (msg.content_encoding as string | null) ?? null,
          }),
        }
      : { body_hidden: true },
    revisions,
    total: revisions.length,
    ...(privacy.canReadBodies ? {} : { privacy_notice: PRIVACY_BODIES_NOTICE }),
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/conversations/:id/messages/:messageId — delete ONE message
// (its content, its row, and its slice of the search index). Requires the
// delete scope, like conversation deletion.
// ---------------------------------------------------------------------------

v1.delete("/conversations/:id/messages/:messageId", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "delete")) return scopeError(c, "delete");

  const conversationId = c.req.param("id");
  const messageId = c.req.param("messageId");

  const deleted = await deleteMessage(
    c.env,
    auth.organizationId,
    conversationId,
    messageId,
    auth,
  );
  if (!deleted) {
    return c.json({ error: "not_found", message: "Conversation or message not found" }, 404);
  }

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "message.delete", "message", messageId, {
    conversation_id: conversationId,
  });
  await emitWebhookEvent(
    c.env,
    auth,
    "message.deleted",
    { conversation_id: conversationId, message_id: messageId },
    deferFor(c),
  );

  return c.json({ deleted: true, message_id: messageId });
});

// ---------------------------------------------------------------------------
// GET /api/v1/search — mirror of search
// ---------------------------------------------------------------------------

v1.get("/search", async (c) => {
  const auth = c.get("auth");
  if (!hasScope(auth, "search")) return scopeError(c, "search");

  const query = c.req.query("q")?.trim();
  if (!query) return c.json({ error: "missing_query" }, 400);
  // Bound query length — an unbounded query is a cost/latency/DoS surface
  // against the shared FTS index.
  if (query.length > MAX_SEARCH_QUERY_CHARS) {
    return c.json(
      { error: "query_too_long", message: `Search query exceeds ${MAX_SEARCH_QUERY_CHARS} characters.` },
      400,
    );
  }
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? "5") || 5, 1), 20);
  const conversationId = c.req.query("conversation_id") || undefined;
  const tagsParam = c.req.query("tags");
  const tags = tagsParam ? tagsParam.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
  const project = c.req.query("project") || undefined;

  const privacy = await loadPrivacy(c.env.DB, auth.organizationId);
  // A search without a conversation_id spans all conversations; honor the
  // org's cross-conversation privacy setting.
  if (!privacy.canReadCrossConversation && !conversationId) {
    return c.json({ results: [], total: 0, privacy_notice: PRIVACY_CROSS_CONVERSATION_NOTICE });
  }

  // Search budget (engram#451): counted BEFORE the query embedding — that
  // and the vector/FTS query are the cost being bounded.
  const searchCheck = await checkAndTrackSearch(c.env.DB, auth.organizationId, auth.tier);
  if (!searchCheck.allowed) {
    return c.json(
      {
        error: searchCheck.error,
        limit: searchCheck.limit,
        used: searchCheck.used,
        tier: searchCheck.tier,
        upgrade_url: "https://getengram.app/pricing",
      },
      429,
    );
  }

  const raw = await searchConversations(
    c.env,
    auth.organizationId,
    query,
    limit,
    conversationId,
    tags,
    undefined, // snippetChars
    undefined, // minScore
    undefined, // dedupe
    project,
    auth.seatId, // private-space filter (engram#264)
  );
  const results = privacy.canReadBodies ? raw : stripBodyFields(raw);

  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "search", undefined, undefined, {
    query,
    results: results.length,
    source: "rest",
  });

  const notice = isWeakPage(results) ? { notice: WEAK_PAGE_NOTICE } : {};
  return c.json(
    privacy.canReadBodies
      ? { results, total: results.length, ...notice }
      : { results, total: results.length, privacy_notice: PRIVACY_BODIES_NOTICE, ...notice },
  );
});
