import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import app from "../index.js";
import { storageLimitFor } from "../services/tier.js";
import { applyAllMigrations } from "./miniflare.js";
import { createMockEnv } from "./helpers.js";
import type { Env } from "../types.js";

/**
 * PATCH /admin/users/:id writes the seat limit with the tier (engram#846).
 *
 * A plan given by hand has no Stripe subscription to set seat_limit, and the
 * invite check (routes/seats.ts) and Team's pooled storage both read it. A
 * tier-only update left a Team or Enterprise org able to invite one person.
 *
 * The real app (so the admin bearer check is the real one) and real SQLite
 * with the real migrations.
 */

const ADMIN = "admin-secret-846-test";
const ORG = "org_846";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

describe("PATCH /admin/users/:id seat limit (engram#846), against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "admin-tier-seat-limit" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    await db.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(ORG, "Org").run();
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  async function patch(body: Record<string, unknown>) {
    const res = await app.fetch(
      new Request(`https://mcp.example.test/admin/users/${ORG}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { ...createMockEnv(db), ADMIN_SECRET: ADMIN } as unknown as Env,
      ctx,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function row() {
    return db
      .prepare("SELECT tier, seat_limit FROM organizations WHERE id = ?")
      .bind(ORG)
      .first<{ tier: string; seat_limit: number }>();
  }

  it("refuses team and enterprise without a seat limit, and changes nothing", async () => {
    for (const tier of ["team", "enterprise"]) {
      const res = await patch({ tier });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("seat_limit_required");
    }
    expect(await row()).toEqual({ tier: "free", seat_limit: 1 });
  });

  it("refuses a seat limit that is not a whole number in range", async () => {
    for (const seat_limit of [1, 0, -3, 2.5, "5", 100_001]) {
      const res = await patch({ tier: "team", seat_limit });
      expect(res.status, String(seat_limit)).toBe(400);
      expect(res.body.error).toBe("invalid_seat_limit");
    }
    expect((await patch({ tier: "enterprise", seat_limit: 0 })).status).toBe(400);
    expect(await row()).toEqual({ tier: "free", seat_limit: 1 });
  });

  it("writes the seat limit with a team grant, which pools the storage", async () => {
    const res = await patch({ tier: "team", seat_limit: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: true, id: ORG, tier: "team", seat_limit: 5 });
    const org = await row();
    expect(org).toEqual({ tier: "team", seat_limit: 5 });
    expect(storageLimitFor("team", org!.seat_limit)).toBe(5_000_000);
  });

  it("writes the seat limit with an enterprise grant; one seat is allowed there", async () => {
    expect((await patch({ tier: "enterprise", seat_limit: 250 })).status).toBe(200);
    expect(await row()).toEqual({ tier: "enterprise", seat_limit: 250 });
    expect((await patch({ tier: "enterprise", seat_limit: 1 })).status).toBe(200);
    expect(await row()).toEqual({ tier: "enterprise", seat_limit: 1 });
  });

  it("puts a one-seat plan back to one seat, and refuses more", async () => {
    await patch({ tier: "team", seat_limit: 8 });
    const refused = await patch({ tier: "pro", seat_limit: 8 });
    expect(refused.status).toBe(400);
    expect(await row()).toEqual({ tier: "team", seat_limit: 8 });

    expect((await patch({ tier: "pro" })).status).toBe(200);
    expect(await row()).toEqual({ tier: "pro", seat_limit: 1 });
    expect((await patch({ tier: "free", seat_limit: 1 })).status).toBe(200);
    expect(await row()).toEqual({ tier: "free", seat_limit: 1 });
  });

  it("records the seat limit in the audit log", async () => {
    await patch({ tier: "team", seat_limit: 3 });
    const entry = await db
      .prepare("SELECT metadata FROM audit_log WHERE organization_id = ? AND action = 'admin.user.tier_change' ORDER BY rowid DESC LIMIT 1")
      .bind(ORG)
      .first<{ metadata: string }>();
    expect(JSON.parse(entry!.metadata)).toEqual({ tier: "team", seat_limit: 3 });
  });
});
