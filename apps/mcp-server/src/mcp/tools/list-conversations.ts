import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  listConversations as dbListConversations,
  countConversations as dbCountConversations,
} from "@getengram/db";
import { audit } from "../../services/audit.js";
import {
  loadPrivacy,
  PRIVACY_CROSS_CONVERSATION_NOTICE,
} from "../../services/privacy.js";
import { hasScope, scopeError } from "../scopes.js";
import { firstRunActivation } from "../coaching.js";
import type { Env, AuthContext } from "../../types.js";
import { dbFor } from "../../services/shards.js";

export function registerListConversations(
  server: McpServer,
  env: Env,
  auth: AuthContext
) {
  server.registerTool(
    "list_conversations",
    {
      description: "List conversations with filtering and sorting options.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(20),
        offset: z.number().int().min(0).optional().default(0),
        agent_id: z.string().optional().describe("Filter by agent ID"),
        tags: z.array(z.string()).optional().describe("Filter by tags"),
        sort: z
          .enum(["created_at", "updated_at", "message_count"])
          .optional()
          .default("updated_at"),
        order: z.enum(["asc", "desc"]).optional().default("desc"),
      },
      outputSchema: {
        conversations: z.array(
          z
            .object({
              id: z.string().optional(),
              title: z.string().nullable().optional(),
              agent_id: z.string().nullable().optional(),
              tags: z.array(z.string()).optional(),
              metadata: z.record(z.string(), z.unknown()).optional(),
              message_count: z.number().optional(),
              created_at: z.string().optional(),
              updated_at: z.string().optional(),
            })
            .loose(),
        ),
        activation: z.string().optional(),
        privacy_notice: z.string().optional(),
        total: z.number(),
        limit: z.number().optional(),
        offset: z.number().optional(),
      },
      annotations: {
        title: "List conversations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      if (!hasScope(auth, "read")) return scopeError("read");
      await audit(env.DB, auth.organizationId, auth.apiKeyId, "conversation.list");

      // Listing all conversations is cross-conversation metadata sharing;
      // honor the org's privacy setting.
      const privacy = await loadPrivacy(env.DB, auth.organizationId);
      if (!privacy.canReadCrossConversation) {
        const payload = {
          conversations: [],
          total: 0,
          privacy_notice: PRIVACY_CROSS_CONVERSATION_NOTICE,
        };
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(payload) },
          ],
          structuredContent: payload,
        };
      }

      const filter = {
        agentId: params.agent_id,
        tags: params.tags,
        viewerSeatId: auth.seatId ?? null,
        filterVisibility: true,
      };
      // The page and its count share one WHERE clause (engram#540): `total`
      // is the number of conversations the filters match, not the page size.
      // The account's own database (engram#394).
      const data = await dbFor(env, auth.organizationId);
      const [result, counted] = await Promise.all([
        dbListConversations(data, auth.organizationId, {
          limit: params.limit,
          offset: params.offset,
          sort: params.sort,
          order: params.order,
          ...filter,
        }),
        dbCountConversations(data, auth.organizationId, filter),
      ]);

      const conversations = (result.results as Array<Record<string, unknown>>).map(
        ({ organization_id: _o, ...c }) => ({
          ...c,
          tags: JSON.parse((c.tags as string) || "[]"),
          metadata: JSON.parse((c.metadata as string) || "{}"),
        }),
      );

      // First-run forcing function: a fresh connector's probe often lands
      // here — carry the activation script so the model drives the first save.
      const activation = await firstRunActivation(env, auth);
      const payload = {
        conversations,
        total: counted?.count ?? conversations.length,
        limit: params.limit,
        offset: params.offset,
        ...(activation ? { activation } : {}),
      };
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(payload),
          },
        ],
        structuredContent: payload,
      };
    }
  );
}
