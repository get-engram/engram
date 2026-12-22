import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callerTags, createConversationDedup } from "../../services/conversation.js";
import { getOrgConversationCount } from "@getengram/db";
import { checkConversationLimit } from "../../services/tier.js";
import { emitWebhookEvent } from "../../services/webhooks.js";
import { deferWith, type Defer } from "../../services/background.js";
import { audit } from "../../services/audit.js";
import { isExternalOAuthClient } from "../auth-kind.js";
import { credentialError, hasCredentialInNote } from "../connector-credentials.js";
import { limitMessage } from "../usage-messaging.js";
import { hasScope, scopeError } from "../scopes.js";
import type { Env, AuthContext } from "../../types.js";
import { orgDatabases } from "../../services/shards.js";

export function registerCreateConversation(
  server: McpServer,
  env: Env,
  auth: AuthContext,
  defer: Defer = deferWith(undefined),
) {
  server.registerTool(
    "create_conversation",
    {
      description:
        "Create a new conversation and return its conversation_id, used to group subsequently appended messages under one topic. Memory is scoped to the user's account; on multi-seat team accounts, a stored conversation is visible to the whole team by default and can be restricted to its creator with visibility 'private'.",
      inputSchema: {
        title: z.string().optional().describe("Title for the conversation"),
        // Example names a generic value rather than a competing assistant:
        // the Claude directory review asks listings not to reference other
        // AI systems, and a schema example is listing surface too.
        agent_id: z.string().optional().describe("Agent identifier (e.g. \"assistant\")"),
        tags: z.array(z.string()).optional().describe("Tags for filtering"),
        metadata: z.record(z.string(), z.unknown()).optional().describe("Arbitrary metadata"),
        visibility: z
          .enum(["shared", "private"])
          .optional()
          .describe("Team accounts: 'private' keeps this conversation visible only to the seat that created it. Default 'shared' (org-wide)."),
      },
      outputSchema: {
        conversation_id: z.string().describe("The id of the created conversation"),
        existing: z
          .boolean()
          .optional()
          .describe("True when an import_fingerprint matched a previously imported conversation"),
        message_count: z.number().optional(),
      },
      annotations: {
        title: "Create conversation",
        readOnlyHint: false,
        destructiveHint: false,
        // Two identical calls create two conversations (unless an
        // import_fingerprint matches) — not idempotent.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params) => {
      if (!hasScope(auth, "write")) return scopeError("write");
      const isOAuth = isExternalOAuthClient(auth);
      if (isOAuth && hasCredentialInNote(params)) return credentialError();
      // Check conversation limit
      const countResult = await getOrgConversationCount(env.DB, auth.organizationId);
      const currentCount = countResult?.count ?? 0;
      const tierCheck = checkConversationLimit(auth.tier, currentCount);

      if (!tierCheck.allowed) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: tierCheck.error,
                message: limitMessage({
                  unit: "conversations",
                  tier: tierCheck.tier,
                  limit: tierCheck.limit,
                  used: tierCheck.used,
                  isOAuth,
                }),
                limit: tierCheck.limit,
                used: tierCheck.used,
                tier: tierCheck.tier,
                upgrade_url: isOAuth
                  ? "https://getengram.app/dashboard"
                  : "https://getengram.app/pricing",
              }),
            },
          ],
          isError: true,
        };
      }

      const where = await orgDatabases(env, auth.organizationId);
      const created = await createConversationDedup(
        where.data,
        auth.organizationId,
        params.title,
        params.agent_id,
        // Never the tag that marks the default Memory: only the server sets it.
        callerTags(params.tags),
        params.metadata as Record<string, unknown>,
        { seatId: auth.seatId, visibility: params.visibility },
        where.main,
      );
      const id = created.id;

      if (!created.existing) {
        await audit(env.DB, auth.organizationId, auth.apiKeyId, "conversation.create", "conversation", id);
        await emitWebhookEvent(
          env,
          auth,
          "conversation.created",
          { conversation_id: id, title: params.title ?? null },
          defer,
          { visibility: params.visibility ?? "shared" },
        );
      }

      // `existing` lets importers skip conversations already imported
      // (engram#254 — same import_fingerprint in metadata).
      const payload = {
        conversation_id: id,
        ...(created.existing
          ? { existing: true, message_count: created.message_count }
          : {}),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    }
  );
}
