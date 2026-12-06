import type { Env } from "../types.js";
import { lifecycleMail } from "../services/secrets.js";
import { dbFor, rowsAcrossOrgs } from "../services/shards.js";

/**
 * Weekly memory digest (engram#256), sent Mondays from the 13:00 cron.
 * Only orgs that were ACTIVE this week (stored at least one message) and
 * haven't opted out get one — a quiet week sends nothing, so the digest
 * can't become spam. engram-web renders and sends the branded email.
 */

interface WeeklyRow {
  id: string;
  name: string;
  email: string;
  saved: number;
}

export async function sendWeeklyDigests(env: Env): Promise<number> {
  if (!env.APP_URL) return 0;
  const mail = lifecycleMail(env);
  if (!mail) return 0;

  // Orgs with activity in the last 7 days, an email, and no opt-out. The
  // week's messages are counted per org first, read through
  // idx_messages_created, and only then matched to organizations. Joined
  // directly, SQLite with statistics read each org's messages through
  // idx_messages_org, which is every message ever stored (engram#743).
  // message-window-plans.d1.test.ts checks the plan with and without
  // statistics. The two steps are separate reads because an organization's
  // messages can be in another database than its row (engram#394).
  const week = await rowsAcrossOrgs<{ organization_id: string; saved: number }>(
    env,
    (s) =>
      `SELECT organization_id, COUNT(*) AS saved
       FROM messages INDEXED BY idx_messages_created
       WHERE created_at >= datetime('now', '-7 days')${s.and("organization_id")}
       GROUP BY organization_id`,
  );
  const saved = new Map(week.map((r) => [r.organization_id, r.saved]));
  const active = { results: [] as WeeklyRow[] };
  const ids = [...saved.keys()];
  for (let i = 0; i < ids.length && active.results.length < 500; i += 500) {
    const orgs = await env.DB.prepare(
      `SELECT id, name, email FROM organizations
       WHERE id IN (SELECT value FROM json_each(?))
         AND deleted_at IS NULL
         AND email IS NOT NULL
         AND digest_opt_out = 0`,
    )
      .bind(JSON.stringify(ids.slice(i, i + 500)))
      .all<Omit<WeeklyRow, "saved">>();
    for (const o of orgs.results ?? []) {
      if (active.results.length < 500) active.results.push({ ...o, saved: saved.get(o.id) ?? 0 });
    }
  }

  let sent = 0;
  for (const org of active.results ?? []) {
    try {
      const orgDb = await dbFor(env, org.id);
      const [searches, titles] = await Promise.all([
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM audit_log
           WHERE organization_id = ? AND action = 'search'
             AND created_at >= datetime('now', '-7 days')`,
        )
          .bind(org.id)
          .first<{ n: number }>(),
        orgDb.prepare(
          `SELECT title FROM conversations
           WHERE organization_id = ? AND updated_at >= datetime('now', '-7 days')
             AND title IS NOT NULL AND title != ''
           ORDER BY updated_at DESC LIMIT 3`,
        )
          .bind(org.id)
          .all<{ title: string }>(),
      ]);

      const unsubscribeUrl = await mail.unsubscribeUrl(org.id);
      const res = await fetch(`${env.APP_URL}/api/email/weekly-digest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mail.bearer}`,
        },
        body: JSON.stringify({
          to: org.email,
          name: org.name,
          org_id: org.id,
          saved: org.saved,
          searches: searches?.n ?? 0,
          highlights: (titles.results ?? []).map((t) => t.title),
          unsubscribe_url: unsubscribeUrl,
        }),
      });
      if (res.ok) sent++;
    } catch (err) {
      console.error(`[digest] Failed for org ${org.id}:`, err);
    }
  }
  return sent;
}
