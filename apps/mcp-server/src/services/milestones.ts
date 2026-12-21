import type { Env } from "../types.js";

// Ascending storage thresholds worth celebrating (engram#256). The
// highest announced one is stored per org, so each fires exactly once
// and a bulk import that blows through several announces only the
// largest.
const THRESHOLDS = [100, 1_000, 10_000, 100_000, 1_000_000] as const;

function milestoneMessage(threshold: number): string {
  return `Your Engram memory now holds at least ${threshold.toLocaleString("en-US")} messages.`;
}

/**
 * Announce the highest threshold reached, even if it was crossed during
 * background capture. A missed notice must never fail the append.
 */
export async function checkMilestone(
  env: Env,
  organizationId: string,
  storedTotal: number | undefined,
  apiKeyConversationMetadata?: unknown,
): Promise<string | undefined> {
  if (typeof storedTotal !== "number" || storedTotal < THRESHOLDS[0]) return undefined;

  const crossed = [...THRESHOLDS].reverse().find((t) => storedTotal >= t);
  if (!crossed) return undefined;

  try {
    // Syncer marks the conversation at creation, not individual messages.
    if (
      typeof apiKeyConversationMetadata === "string" &&
      JSON.parse(apiKeyConversationMetadata)?.capturedBy === "engram-daemon"
    ) return undefined;

    // Atomic claim: only one concurrent append wins the announcement.
    const updated = await env.DB.prepare(
      `UPDATE organizations SET milestone_announced = ?
       WHERE id = ? AND milestone_announced < ?`,
    )
      .bind(crossed, organizationId, crossed)
      .run();
    if (updated.meta?.changes === 0) return undefined;
    return milestoneMessage(crossed);
  } catch {
    return undefined;
  }
}
