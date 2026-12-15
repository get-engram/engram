import { variant, monthly } from "../../services/capacity.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TIER_LIMITS } from "@getengram/shared";
import { getUsage, getOrganizationById, getStorageUsed } from "@getengram/db";
import { storageLimitFor } from "../../services/tier.js";
import { attachmentLimitFor, attachmentUsage } from "../../services/attachments.js";
import { usageMeter, meterBar, storageNote } from "../usage-messaging.js";
import { isExternalOAuthClient } from "../auth-kind.js";
import { firstRunActivationForCount } from "../coaching.js";
import type { Env, AuthContext } from "../../types.js";

/**
 * memory_status — "how full is my memory?" Read-only usage meter for any
 * client. ChatGPT/Claude relay the bar string verbatim, which gives users
 * a visual without any UI surface.
 */
export function registerMemoryStatus(
  server: McpServer,
  env: Env,
  auth: AuthContext,
) {
  server.registerTool(
    "memory_status",
    {
      description:
        "Show how full the user's Engram memory is: lifetime storage used vs the plan's capacity, plus a monthly meter on plans that have one. Returns a ready-to-display progress bar string.",
      inputSchema: {},
      outputSchema: {
        tier: z.string(),
        storage: z.object({
          used: z.number(),
          limit: z.number().describe("-1 means unlimited"),
          remaining: z.number().optional(),
          bar: z.string().optional().describe("e.g. [████████░░] 82%"),
        }),
        monthly: z
          .object({
            used: z.number(),
            limit: z.number(),
            remaining: z.number(),
            bar: z.string().optional(),
          })
          .optional()
          .describe("Monthly velocity meter — only present on tiers with a monthly limit"),
        files: z
          .object({
            used_bytes: z.number(),
            limit_bytes: z.number().describe("0 means the plan keeps notes only; -1 means unlimited"),
            max_file_bytes: z.number(),
          })
          .optional()
          .describe("Images and files kept byte for byte (paid plans)"),
        activation: z.string().optional(),
        note: z.string(),
      },
      annotations: {
        title: "Memory status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const [org, usage, storageRow, files] = await Promise.all([
        getOrganizationById(env.DB, auth.organizationId) as Promise<{
          seat_limit?: number;
        } | null>,
        getUsage(env.DB, auth.organizationId) as Promise<{
          messages_stored: number;
        } | null>,
        getStorageUsed(env.DB, auth.organizationId),
        attachmentUsage(env.DB, auth.organizationId, auth.tier).catch(() => null),
      ]);

      const storageUsed = storageRow?.messages_stored_total ?? 0;
      const plan=variant(auth.tier,org);
      const storageLimit = storageLimitFor(auth.tier, org?.seat_limit ?? 1)+(plan?.storage ?? 0);
      const monthlyLimit = monthly(auth.tier,!!plan?.max,usage).messages_per_month;
      const monthlyUsed = usage?.messages_stored ?? 0;

      const isOAuth = isExternalOAuthClient(auth);

      const monthlyMeter = usageMeter(monthlyUsed, monthlyLimit);
      const activation = firstRunActivationForCount(auth, storageUsed);
      const payload = {
        tier: auth.tier,
        storage: {
          used: storageUsed,
          limit: storageLimit,
          ...(storageLimit > 0
            ? { remaining: Math.max(0, storageLimit - storageUsed) }
            : {}),
          ...(storageLimit > 0
            ? { bar: meterBar(storageUsed, storageLimit) }
            : {}),
        },
        ...(monthlyMeter
          ? {
              monthly: {
                ...monthlyMeter,
                bar: meterBar(monthlyUsed, monthlyLimit),
              },
            }
          : {}),
        ...(files && files.limit_bytes !== 0
          ? {
              files: {
                ...files,
                // Team pools per seat, known only once the org row is read.
                limit_bytes: attachmentLimitFor(auth.tier, org?.seat_limit ?? 1)+(plan?.files ?? 0),
              },
            }
          : {}),
        note: storageNote(storageLimit, isOAuth),
        // Brand-new accounts get a factual account-state note (coaching.ts) —
        // descriptive only, per directory policy: no directives, no URLs.
        ...(activation ? { activation } : {}),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  );
}
