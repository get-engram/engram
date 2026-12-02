import type { Context, Next } from "hono";
import { isPaidTier } from "@getengram/shared";
import { getOrganizationById } from "@getengram/db";
import { timingSafeEqual } from "./auth.js";
import { firstPartyToken } from "../services/secrets.js";
import type { Env, AuthContext } from "../types.js";

/**
 * The REST API is part of every paid plan (engram#810).
 *
 * /api/v1 is programmatic access: a backend, a cron job or a script reading
 * and writing memory directly. The Free plan keeps every way of using Engram
 * that isn't that: the connected apps and the MCP server, the command-line
 * tool (it speaks MCP and never calls /api/v1), and the dashboard, whose
 * import does call /api/v1 from the website's server and says so with the
 * header below.
 *
 * Two kinds of Free account still get through:
 *   - one created before REST_API_PAID_SINCE. It signed up when the Free plan
 *     listed the REST API, and whatever it built on it keeps working.
 *   - the website acting for a signed-in person (FIRST_PARTY_HEADER).
 *
 * The export under /api/v1/export is mounted ahead of this and is not gated:
 * taking your data out is never a paid feature.
 */

/** Free accounts created from this moment on don't get the REST API. */
export const REST_API_PAID_SINCE = Date.parse("2026-12-03T00:00:00Z");

/** The header the website's server sends with a dashboard request. */
export const FIRST_PARTY_HEADER = "X-Engram-First-Party";

/**
 * When an account was created, in ms. D1 holds both "2026-11-02 10:00:00"
 * (SQLite's own, UTC) and ISO strings. NaN when it can't be read.
 */
export function createdAtMs(value: unknown): number {
  if (typeof value !== "string" || !value) return Number.NaN;
  const iso = value.includes("T") ? value : value.replace(" ", "T");
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`);
}

export async function restApiPlanGate(
  c: Context<{ Bindings: Env; Variables: { auth: AuthContext } }>,
  next: Next,
) {
  const auth = c.get("auth");
  if (auth.isAdmin || isPaidTier(auth.tier)) return next();

  const shown = c.req.header(FIRST_PARTY_HEADER);
  if (shown) {
    const token = await firstPartyToken(c.env);
    if (token && timingSafeEqual(shown, token)) return next();
  }

  // An account that can't be read is let through: a lookup that fails must
  // not take the API away from someone who had it.
  const org = (await getOrganizationById(c.env.DB, auth.organizationId).catch(() => null)) as {
    created_at?: unknown;
  } | null;
  const created = createdAtMs(org?.created_at);
  if (!org || Number.isNaN(created) || created < REST_API_PAID_SINCE) return next();

  return c.json(
    {
      error: "plan_required",
      message:
        "The REST API is part of the Pro and Team plans. The Engram apps, the MCP server and the command-line tool work on the Free plan. Upgrade at https://getengram.app/pricing",
      tier: auth.tier,
      upgrade_url: "https://getengram.app/pricing",
    },
    403,
  );
}
