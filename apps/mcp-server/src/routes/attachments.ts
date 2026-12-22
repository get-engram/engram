import { Hono } from "hono";
import { ATTACHMENT_MAX_FILE_BYTES, CONVERSATION_MODIFY_REFUSAL } from "@getengram/shared";
import { getConversationById, getOrganizationById } from "@getengram/db";
import { dbFor } from "../services/shards.js";
import {
  attachmentKey,
  attachmentUsage,
  deleteAttachment,
  getAttachment,
  listConversationAttachments,
  publicAttachment,
  signedAttachmentUrl,
  signedAttachmentValid,
  storeAttachment,
  type AttachmentRow,
} from "../services/attachments.js";
import { assertWritesEnabled } from "../services/conversation.js";
import { canAccessConversation, canModifyConversation } from "../services/spaces.js";
import { audit } from "../services/audit.js";
import { denyUnlessScope } from "./guards.js";
import type { Env, AuthContext } from "../types.js";

type HonoEnv = { Bindings: Env; Variables: { auth: AuthContext } };

/**
 * Images and files kept byte for byte (engram#829).
 *
 *   POST   /api/attachments?conversation_id=…&filename=…   body: the file's bytes
 *   GET    /api/attachments?conversation_id=…               a conversation's files
 *   GET    /api/attachments/usage                           bytes used and the plan's limit
 *   GET    /api/attachments/:id                             the file
 *   GET    /api/attachments/:id/url                         a 15-minute link that needs no key
 *   DELETE /api/attachments/:id
 *
 * Outside /api/v1 on purpose: the CLI uploads here with the same key it
 * uses for MCP, and keeping files is decided by the plan, not by API access.
 * Uploading needs a paid plan; reading and deleting never do, so a plan that
 * lapses keeps its files readable.
 */
export const attachments = new Hono<HonoEnv>();

/** The conversation, if this caller may see it. */
async function visibleConversation(c: { env: Env }, auth: AuthContext, conversationId: string) {
  const conv = await getConversationById(await dbFor(c.env, auth.organizationId), conversationId, auth.organizationId);
  if (!conv) return null;
  if (!canAccessConversation(auth, conv as { visibility?: string | null; seat_id?: string | null })) return null;
  return conv;
}

/** The file and its conversation, if this caller may see that conversation. */
async function visibleAttachment(
  c: { env: Env },
  auth: AuthContext,
  id: string,
): Promise<{ row: AttachmentRow; conversation: Record<string, unknown> } | null> {
  const row = await getAttachment(c.env.DB, auth.organizationId, id);
  if (!row) return null;
  const conversation = await visibleConversation(c, auth, row.conversation_id);
  return conversation ? { row, conversation } : null;
}

const notFound = { error: "not_found", message: "No such file." };

function fileResponse(obj: R2ObjectBody, row: AttachmentRow): Response {
  const name = row.filename ?? `${row.id}.${row.media_type.split("/").pop()}`;
  return new Response(obj.body, {
    headers: {
      "Content-Type": row.media_type,
      "Content-Length": String(row.size_bytes),
      // Never rendered as a page on our origin: an image shows inline, a PDF downloads.
      "Content-Disposition": `${row.media_type.startsWith("image/") ? "inline" : "attachment"}; filename="${name}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=300",
    },
  });
}

attachments.post("/", async (c) => {
  const auth = c.get("auth");
  const denied = denyUnlessScope(c, "write");
  if (denied) return denied;
  assertWritesEnabled(c.env);

  const conversationId = c.req.query("conversation_id");
  if (!conversationId) {
    return c.json({ error: "invalid_request", message: "conversation_id is required." }, 400);
  }
  // Refused before the body is read when the size is declared.
  const declared = Number(c.req.header("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > ATTACHMENT_MAX_FILE_BYTES) {
    return c.json(
      { error: "file_too_large", message: "Files up to 10.0 MB are kept.", limit: ATTACHMENT_MAX_FILE_BYTES },
      413,
    );
  }
  if (!(await visibleConversation(c, auth, conversationId))) {
    return c.json({ error: "not_found", message: "No such conversation." }, 404);
  }

  const bytes = new Uint8Array(await c.req.arrayBuffer());
  const org = (await getOrganizationById(c.env.DB, auth.organizationId)) as { seat_limit?: number } | null;
  const result = await storeAttachment(c.env, {
    organizationId: auth.organizationId,
    tier: auth.tier,
    seatLimit: org?.seat_limit ?? 1,
    conversationId,
    bytes,
    filename: c.req.query("filename"),
  });
  if (!result.ok) {
    const { status, ok: _ok, ...body } = result;
    return c.json(body, status);
  }
  if (!result.existing) {
    await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "attachment.create", "attachment", result.attachment.id, {
      conversation_id: conversationId,
      size_bytes: result.attachment.size_bytes,
      media_type: result.attachment.media_type,
    }).catch(() => {});
  }
  return c.json({ ...publicAttachment(result.attachment), existing: result.existing }, result.existing ? 200 : 201);
});

attachments.get("/", async (c) => {
  const auth = c.get("auth");
  const denied = denyUnlessScope(c, "read");
  if (denied) return denied;
  const conversationId = c.req.query("conversation_id");
  if (!conversationId) {
    return c.json({ error: "invalid_request", message: "conversation_id is required." }, 400);
  }
  if (!(await visibleConversation(c, auth, conversationId))) {
    return c.json({ error: "not_found", message: "No such conversation." }, 404);
  }
  const rows = await listConversationAttachments(c.env.DB, auth.organizationId, conversationId);
  return c.json({ attachments: rows.map(publicAttachment) });
});

attachments.get("/usage", async (c) => {
  const auth = c.get("auth");
  const org = (await getOrganizationById(c.env.DB, auth.organizationId)) as { seat_limit?: number } | null;
  return c.json(await attachmentUsage(c.env.DB, auth.organizationId, auth.tier, org?.seat_limit ?? 1));
});

attachments.get("/:id", async (c) => {
  const auth = c.get("auth");
  const denied = denyUnlessScope(c, "read");
  if (denied) return denied;
  const found = await visibleAttachment(c, auth, c.req.param("id"));
  if (!found) return c.json(notFound, 404);
  const { row } = found;
  const obj = await c.env.CONTENT.get(attachmentKey(row.id));
  if (!obj) return c.json({ error: "missing", message: "This file's bytes are missing." }, 410);
  return fileResponse(obj, row);
});

attachments.get("/:id/url", async (c) => {
  const auth = c.get("auth");
  const denied = denyUnlessScope(c, "read");
  if (denied) return denied;
  const found = await visibleAttachment(c, auth, c.req.param("id"));
  if (!found) return c.json(notFound, 404);
  const link = await signedAttachmentUrl(c.env, new URL(c.req.url).origin, found.row.id);
  if (!link) return c.json({ error: "unavailable", message: "Links are not set up on this server." }, 503);
  return c.json(link);
});

attachments.delete("/:id", async (c) => {
  const auth = c.get("auth");
  const denied = denyUnlessScope(c, "delete");
  if (denied) return denied;
  const found = await visibleAttachment(c, auth, c.req.param("id"));
  if (!found) return c.json(notFound, 404);
  // The creator rule, as for the conversation's messages: a file in a
  // conversation another seat started stays, and nothing is written.
  if (!canModifyConversation(auth, found.conversation)) return c.json(CONVERSATION_MODIFY_REFUSAL, 403);
  const { row } = found;
  await deleteAttachment(c.env, auth.organizationId, row.id);
  await audit(c.env.DB, auth.organizationId, auth.apiKeyId, "attachment.delete", "attachment", row.id, {
    conversation_id: row.conversation_id,
  }).catch(() => {});
  return c.json({ deleted: true });
});

/**
 * GET /files/:id?exp=…&sig=… — a signed link from /api/attachments/:id/url.
 * No key: the signature is the credential, for SIGNED_URL_TTL_SECONDS.
 */
export const signedFiles = new Hono<{ Bindings: Env }>();

signedFiles.get("/:id", async (c) => {
  const id = c.req.param("id");
  if (!(await signedAttachmentValid(c.env, id, c.req.query("exp"), c.req.query("sig")))) {
    return c.json({ error: "invalid_link", message: "This link is wrong or has expired." }, 403);
  }
  const row = await c.env.DB.prepare("SELECT * FROM attachments WHERE id = ?").bind(id).first<AttachmentRow>();
  if (!row) return c.json(notFound, 404);
  const obj = await c.env.CONTENT.get(attachmentKey(row.id));
  if (!obj) return c.json({ error: "missing", message: "This file's bytes are missing." }, 410);
  return fileResponse(obj, row);
});
