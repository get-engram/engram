import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getVaultEntriesByIds } from "@getengram/db";
import { audit } from "../../services/audit.js";
import { hasScope, scopeError } from "../scopes.js";
import { VAULT_ENTRY_FIELD_MAX } from "../vault-limits.js";
import type { Env, AuthContext } from "../../types.js";
import { dbFor } from "../../services/shards.js";

export function registerResolveVault(
  server: McpServer,
  env: Env,
  auth: AuthContext
) {
  server.tool(
    "resolve_vault",
    "Retrieve encrypted vault entries by ID. Returns encrypted blobs — decryption happens client-side.",
    {
      vault_ids: z
        .array(z.string())
        .min(1)
        .max(50)
        .describe("Vault entry IDs to resolve (e.g. vlt_abc123)"),
    },
    {
      title: "Resolve vault entries",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (params) => {
      const orgDb = await dbFor(env, auth.organizationId);
      if (!hasScope(auth, "read")) return scopeError("read");
      // An id longer than append_messages accepts names no entry, so it is
      // left out of the lookup and counted, never refused: the SDK asks for
      // every [VAULT:…] token in a message's text, and one a person typed
      // must not stop the real ones beside it from resolving.
      const ids = params.vault_ids.filter((id) => id.length <= VAULT_ENTRY_FIELD_MAX);
      const ignored = params.vault_ids.length - ids.length;
      const result = await getVaultEntriesByIds(
        orgDb,
        ids,
        auth.organizationId
      );

      const entries = result.results.map((r: Record<string, unknown>) => ({
        id: r.id,
        encrypted_value: r.encrypted_value,
        iv: r.iv,
        secret_type: r.secret_type,
        conversation_id: r.conversation_id,
        created_at: r.created_at,
      }));

      await audit(
        env.DB,
        auth.organizationId,
        auth.apiKeyId,
        "vault.resolve",
        "vault",
        ids.length > 0 ? ids.join(",") : undefined,
        { requested: params.vault_ids.length, returned: entries.length, ignored }
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              entries,
              total: entries.length,
            }),
          },
        ],
      };
    }
  );
}
