import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { ATTACHMENT_MAX_FILE_BYTES } from "@getengram/shared";
import { insertConversation } from "@getengram/db";
import { appendMessages, deleteMessage, deleteConversation } from "../services/conversation.js";
import {
  attachmentKey,
  attachmentLimitFor,
  signedAttachmentValid,
  sniffMediaType,
  storeAttachment,
  sweepAttachments,
} from "../services/attachments.js";
import { attachments, signedFiles } from "../routes/attachments.js";
import { moveConversation } from "../routes/merge-orgs.js";
import { purgeDeletedOrganizations } from "../cron/purge-deleted.js";
import { applyAllMigrations } from "./miniflare.js";
import type { AuthContext, Env } from "../types.js";

/**
 * Images and files kept byte for byte on paid plans (engram#829), against
 * real SQLite and R2: the plan gate, the type and size checks, the storage
 * limit, a retried upload, linking to the message that names the file, and
 * that every way a file can go (its message, its conversation, the account,
 * the nightly sweep) removes the object as well as the row.
 */

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const pdf = (n: number) => {
  const b = new Uint8Array(n);
  b.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
  b[n - 1] = n % 251;
  return b;
};

describe("kept images and files (engram#829), against real SQLite and R2", () => {
  let mf: Miniflare;
  let db: D1Database;
  let content: R2Bucket;
  let chunks: R2Bucket;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "attachments" },
      r2Buckets: { CHUNKS: "chunks", CONTENT: "content" },
    });
    db = await mf.getD1Database("DB");
    content = (await mf.getR2Bucket("CONTENT")) as unknown as R2Bucket;
    chunks = (await mf.getR2Bucket("CHUNKS")) as unknown as R2Bucket;
    await applyAllMigrations(db);
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  function makeEnv(): Env {
    return {
      DB: db,
      CHUNKS: chunks,
      CONTENT: content,
      ADMIN_SECRET: "test-secret",
      AI: {
        async run(_m: string, input: { text: string[] }) {
          return { data: input.text.map(() => Array(768).fill(0.01)) };
        },
      },
      VECTORIZE: {
        async upsert() {
          return { mutationId: "m" };
        },
        async deleteByIds() {
          return { mutationId: "m" };
        },
        async query() {
          return { matches: [], count: 0 };
        },
        async getByIds() {
          return [];
        },
      },
    } as unknown as Env;
  }

  async function addOrg(id: string, tier = "pro", extra: { deletedAt?: string; seatLimit?: number } = {}) {
    await db.prepare("INSERT INTO organizations (id, name, tier) VALUES (?, ?, ?)").bind(id, id, tier).run();
    if (extra.deletedAt) {
      await db.prepare("UPDATE organizations SET deleted_at = ? WHERE id = ?").bind(extra.deletedAt, id).run();
    }
    if (extra.seatLimit) {
      await db.prepare("UPDATE organizations SET seat_limit = ? WHERE id = ?").bind(extra.seatLimit, id).run();
    }
  }

  async function addConversation(org: string, conv: string) {
    await insertConversation(db, conv, org, `title ${conv}`, null, [], {});
  }

  async function store(org: string, conv: string, bytes: Uint8Array, tier = "pro", filename?: string) {
    return storeAttachment(makeEnv(), { organizationId: org, tier, conversationId: conv, bytes, filename });
  }

  async function rowCount(where: string, ...binds: string[]) {
    const r = await db
      .prepare(`SELECT COUNT(*) AS n FROM attachments WHERE ${where}`)
      .bind(...binds)
      .first<{ n: number }>();
    return r?.n ?? 0;
  }

  /** The routes behind a stand-in for authMiddleware. */
  function app(auth: Partial<AuthContext> & { organizationId: string; tier: string }) {
    const a = new Hono<{ Bindings: Env; Variables: { auth: AuthContext } }>();
    a.use("*", async (c, next) => {
      c.set("auth", { apiKeyId: "key_test", scopes: ["read", "write", "delete"], ...auth } as AuthContext);
      await next();
    });
    a.route("/api/attachments", attachments);
    a.route("/files", signedFiles);
    return a;
  }

  // ── What is kept ─────────────────────────────────────────────────────────

  it("knows a file by its first bytes, never its name", () => {
    expect(sniffMediaType(PNG)).toBe("image/png");
    expect(sniffMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMediaType(new TextEncoder().encode("GIF89a..."))).toBe("image/gif");
    expect(sniffMediaType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffMediaType(pdf(10))).toBe("application/pdf");
    expect(sniffMediaType(new TextEncoder().encode("MZ\x90\0 not a picture"))).toBeNull();
    expect(sniffMediaType(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
  });

  it("limits: free keeps notes only, team pools per seat, enterprise pools per contracted seat", () => {
    expect(attachmentLimitFor("free")).toBe(0);
    expect(attachmentLimitFor("pro")).toBe(5 * 1024 ** 3);
    expect(attachmentLimitFor("student")).toBe(5 * 1024 ** 3);
    expect(attachmentLimitFor("team", 3)).toBe(30 * 1024 ** 3);
    expect(attachmentLimitFor("enterprise", 2)).toBe(50 * 1024 ** 3);
  });

  it("refuses the Free plan, a file over 10 MB, a type it doesn't keep, and an empty one", async () => {
    await addOrg("org_gate");
    await addConversation("org_gate", "conv_gate");
    expect(await store("org_gate", "conv_gate", PNG, "free")).toMatchObject({ ok: false, status: 402, error: "plan_required" });
    expect(await store("org_gate", "conv_gate", pdf(ATTACHMENT_MAX_FILE_BYTES + 1))).toMatchObject({
      ok: false,
      status: 413,
    });
    expect(await store("org_gate", "conv_gate", new TextEncoder().encode("#!/bin/sh"))).toMatchObject({
      ok: false,
      status: 415,
    });
    expect(await store("org_gate", "conv_gate", new Uint8Array())).toMatchObject({ ok: false, status: 400 });
    expect(await rowCount("organization_id = ?", "org_gate")).toBe(0);
  });

  it("keeps the bytes exactly, and a retry of the same bytes stores nothing twice", async () => {
    await addOrg("org_keep");
    await addConversation("org_keep", "conv_keep");
    const first = await store("org_keep", "conv_keep", PNG, "pro", "../../screen shot.png");
    expect(first).toMatchObject({ ok: true, existing: false });
    if (!first.ok) throw new Error("unreachable");
    expect(first.attachment.filename).toBe("screen shot.png");
    const obj = await content.get(attachmentKey(first.attachment.id));
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(PNG);

    const again = await store("org_keep", "conv_keep", PNG);
    expect(again).toMatchObject({ ok: true, existing: true });
    if (!again.ok) throw new Error("unreachable");
    expect(again.attachment.id).toBe(first.attachment.id);
    expect(await rowCount("organization_id = ?", "org_keep")).toBe(1);
  });

  it("refuses an upload that would pass the plan's storage limit", async () => {
    await addOrg("org_full");
    await addConversation("org_full", "conv_full");
    // Fill to 1 KB under the Pro limit without writing 5 GB.
    await db
      .prepare(
        "INSERT INTO attachments (id, organization_id, conversation_id, media_type, size_bytes, sha256) VALUES ('att_filler', 'org_full', 'conv_full', 'application/pdf', ?, 'x')",
      )
      .bind(5 * 1024 ** 3 - 1024)
      .run();
    expect(await store("org_full", "conv_full", pdf(2048))).toMatchObject({
      ok: false,
      status: 402,
      error: "attachment_storage_full",
    });
    expect(await store("org_full", "conv_full", pdf(512))).toMatchObject({ ok: true });
    await db.prepare("DELETE FROM attachments WHERE id = 'att_filler'").run();
  });

  // ── Linking and deleting ─────────────────────────────────────────────────

  it("a message naming the file claims it; deleting the message removes object and row", async () => {
    await addOrg("org_link");
    await addConversation("org_link", "conv_link");
    await addConversation("org_link", "conv_other");
    const up = await store("org_link", "conv_link", pdf(300), "pro", "report.pdf");
    if (!up.ok) throw new Error("upload failed");
    const id = up.attachment.id;

    // A note copied into another conversation does not take the file.
    await appendMessages(makeEnv(), "org_link", "conv_other", [
      { role: "user", content: `see [file attached: report.pdf, 300 B, id ${id}]` },
    ]);
    expect(await rowCount("id = ? AND message_id IS NULL", id)).toBe(1);

    const [msg] = await appendMessages(makeEnv(), "org_link", "conv_link", [
      { role: "user", content: `here it is [file attached: report.pdf, 300 B, id ${id}]` },
    ]);
    const row = await db.prepare("SELECT message_id FROM attachments WHERE id = ?").bind(id).first<{ message_id: string }>();
    expect(row?.message_id).toBe(msg.id);

    expect(await deleteMessage(makeEnv(), "org_link", "conv_link", msg.id)).toBe(true);
    expect(await rowCount("id = ?", id)).toBe(0);
    expect(await content.head(attachmentKey(id))).toBeNull();
  });

  it("deleting a conversation removes its files, objects first", async () => {
    await addOrg("org_delc");
    await addConversation("org_delc", "conv_delc");
    const a = await store("org_delc", "conv_delc", pdf(100));
    const b = await store("org_delc", "conv_delc", PNG);
    if (!a.ok || !b.ok) throw new Error("upload failed");
    expect(await deleteConversation(makeEnv(), "org_delc", "conv_delc")).toBe(true);
    expect(await rowCount("conversation_id = ?", "conv_delc")).toBe(0);
    expect(await content.head(attachmentKey(a.attachment.id))).toBeNull();
    expect(await content.head(attachmentKey(b.attachment.id))).toBeNull();
  });

  it("moving a conversation to another account takes its files' rows along", async () => {
    await addOrg("org_from");
    await addOrg("org_to");
    await addConversation("org_from", "conv_move");
    const up = await store("org_from", "conv_move", PNG);
    if (!up.ok) throw new Error("upload failed");
    const moved = await moveConversation(makeEnv(), "conv_move", "org_from", "org_to");
    expect(moved.attachments).toBe(1);
    expect(await rowCount("organization_id = ?", "org_to")).toBe(1);
    expect(await content.head(attachmentKey(up.attachment.id))).not.toBeNull();
  });

  it("erasing an account drains its files before the account row goes", async () => {
    await addOrg("org_erase", "pro", { deletedAt: "2020-01-01 00:00:00" });
    await addConversation("org_erase", "conv_erase");
    const up = await store("org_erase", "conv_erase", pdf(200));
    if (!up.ok) throw new Error("upload failed");
    const failures: Array<{ id: string; error: string }> = [];
    await purgeDeletedOrganizations(makeEnv(), failures);
    expect(failures).toEqual([]);
    expect(await rowCount("organization_id = ?", "org_erase")).toBe(0);
    expect(await content.head(attachmentKey(up.attachment.id))).toBeNull();
    expect(await db.prepare("SELECT id FROM organizations WHERE id = 'org_erase'").first()).toBeNull();
  });

  it("the nightly sweep removes day-old unused uploads and files whose conversation is gone", async () => {
    await addOrg("org_sweep");
    await addConversation("org_sweep", "conv_sweep");
    const fresh = await store("org_sweep", "conv_sweep", pdf(50));
    const stale = await store("org_sweep", "conv_sweep", pdf(60));
    if (!fresh.ok || !stale.ok) throw new Error("upload failed");
    await db
      .prepare("UPDATE attachments SET created_at = datetime('now', '-2 days') WHERE id = ?")
      .bind(stale.attachment.id)
      .run();
    await db
      .prepare(
        "INSERT INTO attachments (id, organization_id, conversation_id, message_id, media_type, size_bytes, sha256) VALUES ('att_orphan', 'org_sweep', 'conv_gone', 'msg_gone', 'image/png', 1, 'y')",
      )
      .run();

    const swept = await sweepAttachments(makeEnv());
    expect(swept.unlinked).toBeGreaterThanOrEqual(1);
    expect(swept.orphaned).toBeGreaterThanOrEqual(1);
    expect(await rowCount("id = ?", stale.attachment.id)).toBe(0);
    expect(await content.head(attachmentKey(stale.attachment.id))).toBeNull();
    expect(await rowCount("id = ?", "att_orphan")).toBe(0);
    expect(await rowCount("id = ?", fresh.attachment.id)).toBe(1);
  });

  it("the sweep leaves a split-out account's files alone: its conversations are in another database (engram#394)", async () => {
    await addOrg("org_split");
    for (const [id, binding, state] of [
      ["org_split", "SHARD_A", "live"],
      ["org_sweep_moving", "DB", "moving"],
    ] as const) {
      if (id !== "org_split") await addOrg(id);
      await db
        .prepare("INSERT INTO org_databases (organization_id, binding, state) VALUES (?, ?, ?)")
        .bind(id, binding, state)
        .run();
      await db
        .prepare(
          "INSERT INTO attachments (id, organization_id, conversation_id, message_id, media_type, size_bytes, sha256) VALUES (?, ?, 'conv_elsewhere', 'msg_elsewhere', 'image/png', 1, 'z')",
        )
        .bind(`att_${id}`, id)
        .run();
    }

    await sweepAttachments(makeEnv());
    expect(await rowCount("id = ?", "att_org_split")).toBe(1);
    expect(await rowCount("id = ?", "att_org_sweep_moving")).toBe(1);
  });

  // ── The routes ───────────────────────────────────────────────────────────

  it("routes: upload, list, read the bytes, a signed link, and delete", async () => {
    await addOrg("org_http");
    await addConversation("org_http", "conv_http");
    const a = app({ organizationId: "org_http", tier: "pro" });
    const env = makeEnv();

    const up = await a.request(
      "/api/attachments?conversation_id=conv_http&filename=shot.png",
      { method: "POST", body: PNG, headers: { "Content-Type": "application/octet-stream" } },
      env,
    );
    expect(up.status).toBe(201);
    const made = (await up.json()) as { id: string; note: string; media_type: string };
    expect(made.media_type).toBe("image/png");
    expect(made.note).toBe(`[image attached: shot.png, 12 B, id ${made.id}]`);

    const list = await a.request("/api/attachments?conversation_id=conv_http", {}, env);
    expect(((await list.json()) as { attachments: unknown[] }).attachments).toHaveLength(1);

    const got = await a.request(`/api/attachments/${made.id}`, {}, env);
    expect(got.status).toBe(200);
    expect(got.headers.get("Content-Type")).toBe("image/png");
    expect(got.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);

    const link = (await (await a.request(`/api/attachments/${made.id}/url`, {}, env)).json()) as { url: string };
    const u = new URL(link.url);
    const viaLink = await a.request(`${u.pathname}${u.search}`, {}, env);
    expect(viaLink.status).toBe(200);
    expect(new Uint8Array(await viaLink.arrayBuffer())).toEqual(PNG);
    // Its first character changed, always: setting it to a fixed one left
    // the link as it was whenever it already started with that one.
    const sig = u.searchParams.get("sig")!;
    const bad = new URL(u);
    bad.searchParams.set("sig", `${sig[0] === "0" ? "1" : "0"}${sig.slice(1)}`);
    const tampered = await a.request(`${bad.pathname}${bad.search}`, {}, env);
    expect(tampered.status).toBe(403);
    const exp = u.searchParams.get("exp")!;
    expect(await signedAttachmentValid(env, made.id, exp, u.searchParams.get("sig")!, (Number(exp) + 1) * 1000)).toBe(
      false,
    );

    const del = await a.request(`/api/attachments/${made.id}`, { method: "DELETE" }, env);
    expect(del.status).toBe(200);
    expect(await content.head(attachmentKey(made.id))).toBeNull();
  });

  it("routes: Free can't upload but still reads what it kept; another account sees nothing", async () => {
    await addOrg("org_lapsed");
    await addConversation("org_lapsed", "conv_lapsed");
    const up = await store("org_lapsed", "conv_lapsed", PNG);
    if (!up.ok) throw new Error("upload failed");
    const env = makeEnv();

    const lapsed = app({ organizationId: "org_lapsed", tier: "free" });
    const refused = await lapsed.request("/api/attachments?conversation_id=conv_lapsed", { method: "POST", body: PNG }, env);
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as { error: string }).error).toBe("plan_required");
    expect((await lapsed.request(`/api/attachments/${up.attachment.id}`, {}, env)).status).toBe(200);

    await addOrg("org_stranger");
    const stranger = app({ organizationId: "org_stranger", tier: "pro" });
    expect((await stranger.request(`/api/attachments/${up.attachment.id}`, {}, env)).status).toBe(404);
    expect(
      (await stranger.request("/api/attachments?conversation_id=conv_lapsed", { method: "POST", body: PNG }, env)).status,
    ).toBe(404);
  });

  it("routes: a read-only key can't upload", async () => {
    await addOrg("org_ro");
    await addConversation("org_ro", "conv_ro");
    const a = app({ organizationId: "org_ro", tier: "pro", scopes: ["read"] } as never);
    const res = await a.request("/api/attachments?conversation_id=conv_ro", { method: "POST", body: PNG }, makeEnv());
    expect(res.status).toBe(403);
  });
});
