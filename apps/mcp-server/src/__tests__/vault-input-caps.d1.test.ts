import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Engram, generateVaultKey } from "@getengram/sdk";
import { hashApiKey } from "@getengram/shared";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../index.js";
import { createMcpServer } from "../mcp/server.js";
import {
  VAULT_ENTRY_FIELD_MAX,
  VAULT_IV_MAX,
  VAULT_NAME_MAX,
  VAULT_SECRET_TYPE_MAX,
} from "../mcp/vault-limits.js";
import type { AuthContext, Env } from "../types.js";
import { createMockEnv } from "./helpers.js";
import { applyAllMigrations } from "./miniflare.js";

/**
 * The Vault tools' short text inputs have ceilings, against real SQLite with
 * the real migrations. Each value is stored, and names and entry ids are
 * written to the audit log too, so before this a single call could put a
 * value of any length in both. An input over its ceiling is refused by the
 * tool's schema, before any query: nothing is read, stored or audited.
 * resolve_vault is the exception: it leaves an over-long id out of its
 * lookup and counts it, so one bad token never stops the real ones resolving.
 *
 * The last block drives the real SDK through the whole app, to show that
 * what shipped clients send is far inside every ceiling.
 */

const WORKER = "https://mcp.example.test";
const ORG = "org_vault_caps";
const CONVERSATION = "conv_vault_caps";
const KEY = `engram_sk_live_${"v".repeat(32)}`;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

const auth: AuthContext = {
  organizationId: ORG,
  apiKeyId: "key_vault_caps",
  tier: "pro",
  scopes: ["read", "write", "search", "delete"],
};

/** A well-formed entry, as the SDK's processContent builds one. */
const ENTRY = {
  id: `vlt_${"e".repeat(21)}`,
  encrypted_value: "ZW5jcnlwdGVkLXZhbHVl",
  iv: "aXZpdml2aXZpdml2",
  secret_type: "api_key",
};

describe("Vault tool inputs have ceilings, against real SQLite", () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  /** The same database, recording every statement prepared and every batch or exec run on it. */
  let recorded: D1Database;
  let queries: string[] = [];

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "vault-input-caps" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    await db.prepare("INSERT INTO organizations (id, name, tier) VALUES (?, 'Vault caps', 'pro')").bind(ORG).run();
    await db
      .prepare("INSERT INTO conversations (id, organization_id, title) VALUES (?, ?, 'Vault caps')")
      .bind(CONVERSATION, ORG)
      .run();
    await db
      .prepare(
        "INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes) VALUES (?, ?, ?, ?, 'Default', 'read,write,search,delete')",
      )
      .bind(auth.apiKeyId, ORG, await hashApiKey(KEY), KEY.slice(0, 20))
      .run();
    // One env for the whole file: its R2 stand-in keeps the message bodies
    // a later read needs.
    env = createMockEnv(db) as unknown as Env;
    recorded = new Proxy(db, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (key === "prepare" || key === "batch" || key === "exec") {
          return (...args: unknown[]) => {
            queries.push(key === "prepare" || key === "exec" ? String(args[0]) : key);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value.bind(target);
      },
    });
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  /** One tool call through the real MCP server, and the statements it ran. */
  async function tool(name: string, args: Record<string, unknown>) {
    const server = createMcpServer({ ...env, DB: recorded } as Env, auth);
    const client = new Client({ name: "vault-input-caps", version: "1.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    queries = [];
    try {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      return { isError: result.isError === true, text, queries };
    } finally {
      await client.close();
    }
  }

  it("has the ceilings the tools publish", () => {
    // Pinned here as well: every test below is written against the constants,
    // so raising one would otherwise move its tests with it.
    expect(VAULT_NAME_MAX).toBe(255);
    expect(VAULT_IV_MAX).toBe(64);
    expect(VAULT_SECRET_TYPE_MAX).toBe(255);
    expect(VAULT_ENTRY_FIELD_MAX).toBe(64);
  });

  /** Every row the organization has where a refused call could have left one. */
  async function footprint() {
    const row = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM audit_log     WHERE organization_id = ?1) AS audit,
                (SELECT COUNT(*) FROM messages      WHERE organization_id = ?1) AS messages,
                (SELECT COUNT(*) FROM secrets_vault WHERE organization_id = ?1) AS entries,
                (SELECT COUNT(*) FROM named_secrets WHERE organization_id = ?1) AS secrets`,
      )
      .bind(ORG)
      .first();
    return row;
  }

  async function lastAudit(action: string) {
    return db
      .prepare(
        "SELECT resource_id, metadata FROM audit_log WHERE organization_id = ? AND action = ? ORDER BY rowid DESC LIMIT 1",
      )
      .bind(ORG, action)
      .first<{ resource_id: string | null; metadata: string }>();
  }

  /**
   * Refused by the schema for `path` being over `max`: an error, no query,
   * and nothing written anywhere.
   */
  async function expectRefusedBeforeAnyQuery(name: string, args: Record<string, unknown>, path: string, max: number) {
    const before = await footprint();
    const answer = await tool(name, args);
    expect(answer.isError, `${name} ${path}`).toBe(true);
    expect(answer.text, `${name} ${path}`).toContain("Input validation error");
    expect(answer.text, `${name} ${path}`).toContain(`<=${max} characters at ${path}`);
    expect(answer.queries, `${name} ${path}`).toEqual([]);
    expect(await footprint(), `${name} ${path}`).toEqual(before);
  }

  describe("over the ceiling: refused before any query", () => {
    it("vault_get and vault_delete refuse a name over VAULT_NAME_MAX", async () => {
      const name = "N".repeat(VAULT_NAME_MAX + 1);
      await expectRefusedBeforeAnyQuery("vault_get", { name }, "name", VAULT_NAME_MAX);
      await expectRefusedBeforeAnyQuery("vault_delete", { name }, "name", VAULT_NAME_MAX);
    });

    it("vault_set refuses a name over VAULT_NAME_MAX, an iv over VAULT_IV_MAX and a secret_type over VAULT_SECRET_TYPE_MAX", async () => {
      const valid = { name: "DEPLOY_TOKEN", encrypted_value: ENTRY.encrypted_value, iv: ENTRY.iv, secret_type: "token" };
      // vault_get and vault_delete refuse such a name because none can be
      // stored: this is what makes that true.
      await expectRefusedBeforeAnyQuery("vault_set", { ...valid, name: "N".repeat(VAULT_NAME_MAX + 1) }, "name", VAULT_NAME_MAX);
      await expectRefusedBeforeAnyQuery("vault_set", { ...valid, iv: "i".repeat(VAULT_IV_MAX + 1) }, "iv", VAULT_IV_MAX);
      await expectRefusedBeforeAnyQuery(
        "vault_set",
        { ...valid, secret_type: "t".repeat(VAULT_SECRET_TYPE_MAX + 1) },
        "secret_type",
        VAULT_SECRET_TYPE_MAX,
      );
    });

    it("append_messages refuses a vault entry with an id, iv or secret_type over VAULT_ENTRY_FIELD_MAX, and stores no message", async () => {
      for (const field of ["id", "iv", "secret_type"] as const) {
        await expectRefusedBeforeAnyQuery(
          "append_messages",
          {
            conversation_id: CONVERSATION,
            messages: [{ role: "user", content: `The deploy key is [VAULT:${ENTRY.id}]` }],
            vault_entries: [{ ...ENTRY, [field]: "x".repeat(VAULT_ENTRY_FIELD_MAX + 1) }],
          },
          `vault_entries[0].${field}`,
          VAULT_ENTRY_FIELD_MAX,
        );
      }
    });
  });

  describe("at the ceiling: accepted", () => {
    it("a secret with the longest name, iv and secret_type is stored, read back and deleted", async () => {
      const name = "N".repeat(VAULT_NAME_MAX);
      const iv = "i".repeat(VAULT_IV_MAX);
      const secretType = "t".repeat(VAULT_SECRET_TYPE_MAX);
      const set = await tool("vault_set", { name, encrypted_value: ENTRY.encrypted_value, iv, secret_type: secretType });
      expect(set.isError).toBe(false);
      expect(JSON.parse(set.text)).toEqual({ stored: true, name, secret_type: secretType });

      const got = await tool("vault_get", { name });
      expect(got.isError).toBe(false);
      expect(JSON.parse(got.text)).toMatchObject({ name, encrypted_value: ENTRY.encrypted_value, iv, secret_type: secretType });
      // Well inside the audit row's limit: kept whole.
      expect((await lastAudit("vault.get"))?.resource_id).toBe(name);

      const deleted = await tool("vault_delete", { name });
      expect(deleted.isError).toBe(false);
      expect(JSON.parse(deleted.text)).toEqual({ deleted: true, name });
    });

    it("append_messages stores an entry whose id, iv and secret_type are all VAULT_ENTRY_FIELD_MAX long", async () => {
      const entry = {
        ...ENTRY,
        id: `vlt_${"b".repeat(VAULT_ENTRY_FIELD_MAX - 4)}`,
        iv: "i".repeat(VAULT_ENTRY_FIELD_MAX),
        secret_type: "t".repeat(VAULT_ENTRY_FIELD_MAX),
      };
      const answer = await tool("append_messages", {
        conversation_id: CONVERSATION,
        messages: [{ role: "user", content: `The deploy key is [VAULT:${entry.id}]` }],
        vault_entries: [entry],
      });
      expect(answer.isError).toBe(false);
      expect(JSON.parse(answer.text)).toMatchObject({ appended: 1, vault_entries_stored: 1 });
      const stored = await db
        .prepare("SELECT id, iv, secret_type FROM secrets_vault WHERE organization_id = ? AND id = ?")
        .bind(ORG, entry.id)
        .first();
      expect(stored).toEqual({ id: entry.id, iv: entry.iv, secret_type: entry.secret_type });
    });
  });

  describe("resolve_vault never refuses an over-long id", () => {
    async function storeEntry(id: string) {
      await db
        .prepare(
          "INSERT INTO secrets_vault (id, organization_id, conversation_id, secret_type, encrypted_value, iv) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(id, ORG, CONVERSATION, ENTRY.secret_type, ENTRY.encrypted_value, ENTRY.iv)
        .run();
    }

    it("returns the real entry beside a 65-character id, with no error, and counts the id it left out", async () => {
      const real = `vlt_${"r".repeat(21)}`;
      await storeEntry(real);
      // Well formed, with no entry: looked up, and not counted as ignored.
      const absent = `vlt_${"q".repeat(21)}`;
      const long = `vlt_${"x".repeat(VAULT_ENTRY_FIELD_MAX - 3)}`;
      expect(long).toHaveLength(65);

      const answer = await tool("resolve_vault", { vault_ids: [long, real, absent] });
      expect(answer.isError).toBe(false);
      const body = JSON.parse(answer.text) as { entries: Array<{ id: string }>; total: number };
      expect(body.total).toBe(1);
      expect(body.entries.map((e) => e.id)).toEqual([real]);
      // Only the ids of a length an entry can have are looked up.
      const lookups = answer.queries.filter((sql) => /FROM secrets_vault/i.test(sql));
      expect(lookups).toHaveLength(1);
      expect(lookups[0]).toMatch(/\bid IN \(\?, \?\)/);

      const row = await lastAudit("vault.resolve");
      expect(row?.resource_id).toBe(`${real},${absent}`);
      // ignored counts the id left out for its length, never one not found.
      expect(JSON.parse(row!.metadata)).toEqual({ requested: 3, returned: 1, ignored: 1 });
    });

    it("still looks up an id of exactly VAULT_ENTRY_FIELD_MAX", async () => {
      const id = `vlt_${"m".repeat(VAULT_ENTRY_FIELD_MAX - 4)}`;
      await storeEntry(id);
      const answer = await tool("resolve_vault", { vault_ids: [id] });
      expect(answer.isError).toBe(false);
      expect((JSON.parse(answer.text) as { entries: Array<{ id: string }> }).entries.map((e) => e.id)).toEqual([id]);
      expect(JSON.parse((await lastAudit("vault.resolve"))!.metadata)).toEqual({ requested: 1, returned: 1, ignored: 0 });
    });

    it("answers a call with only over-long ids with no entries, not an error, and looks nothing up", async () => {
      const answer = await tool("resolve_vault", { vault_ids: [`vlt_${"z".repeat(VAULT_ENTRY_FIELD_MAX)}`] });
      expect(answer.isError).toBe(false);
      expect(JSON.parse(answer.text)).toEqual({ entries: [], total: 0 });
      expect(answer.queries.filter((sql) => /secrets_vault/i.test(sql))).toEqual([]);
      const row = await lastAudit("vault.resolve");
      expect(row?.resource_id).toBeNull();
      expect(JSON.parse(row!.metadata)).toEqual({ requested: 1, returned: 0, ignored: 1 });
    });
  });

  describe("what the real SDK sends, through the whole app", () => {
    const SDK_CONVERSATION = "conv_vault_caps_sdk";

    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          if (new URL(request.url).origin !== WORKER) throw new Error(`unexpected request to ${request.url}`);
          return app.fetch(request, env, ctx);
        }),
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const client = async () =>
      new Engram({ apiKey: KEY, baseUrl: WORKER, vault: { encryptionKey: await generateVaultKey() } });

    it("VaultManager.set stores a secret that reads back and deletes", async () => {
      const engram = await client();
      const value = "postgres://app:example-password@db.example.test:5432/app";
      await engram.vault.set("STAGING_DATABASE_URL", value);
      const row = await db
        .prepare("SELECT iv, secret_type FROM named_secrets WHERE organization_id = ? AND name = ?")
        .bind(ORG, "STAGING_DATABASE_URL")
        .first<{ iv: string; secret_type: string }>();
      expect(row?.secret_type).toBe("connection_string");
      expect(row?.iv).toHaveLength(16);
      expect(await engram.vault.get("STAGING_DATABASE_URL")).toBe(value);
      expect(await engram.vault.delete("STAGING_DATABASE_URL")).toBe(true);
    });

    it("store() sends the entries processContent builds, and they resolve back to the original text", async () => {
      await db
        .prepare("INSERT INTO conversations (id, organization_id, title) VALUES (?, ?, 'SDK')")
        .bind(SDK_CONVERSATION, ORG)
        .run();
      const engram = await client();
      // The two longest types processContent assigns (17 characters each),
      // and a provider key.
      const said =
        "Staging is postgres://app:example-password@db.example.test:5432/app " +
        "with DB_PASSWORD=correct-horse-battery, and the deploy token is ghp_" +
        "A".repeat(36);
      expect(await engram.store({ conversationId: SDK_CONVERSATION, messages: [{ role: "user", content: said }] })).toMatchObject({
        appended: 1,
      });

      const entries = (
        await db
          .prepare("SELECT id, iv, secret_type FROM secrets_vault WHERE organization_id = ? AND conversation_id = ? ORDER BY rowid")
          .bind(ORG, SDK_CONVERSATION)
          .all<{ id: string; iv: string; secret_type: string }>()
      ).results;
      expect(entries.map((e) => e.secret_type)).toEqual(["connection_string", "secret_assignment", "api_key"]);
      for (const e of entries) {
        expect(e.id).toMatch(/^vlt_[A-Za-z0-9]{21}$/);
        expect(e.iv).toHaveLength(16);
      }

      const { messages } = await engram.getConversation(SDK_CONVERSATION);
      expect(messages[0].content).not.toContain("example-password");
      const [resolved] = await engram.resolveSecrets(messages);
      expect(resolved.content).toBe(said);
    });
  });
});
