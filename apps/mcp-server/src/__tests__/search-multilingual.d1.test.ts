import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Miniflare } from "miniflare";
import { insertChunks, insertConversation } from "@getengram/db";
import { EMBEDDING_MODEL, summarizeChunk } from "@getengram/shared";
import { searchConversations } from "../services/search.js";
import { MULTILINGUAL_MODEL, RERANK_MODEL } from "../services/relevance-check.js";
import type { Env } from "../types.js";
import { createMockEnv } from "./helpers.js";
import { applyAllMigrations } from "./miniflare.js";

describe("multilingual search with real keyword and ownership lookups", () => {
  const org = "org_contracts";
  const spanish = "¿Dónde está el contrato del proveedor?";
  const english = "Where is the supplier contract?";
  const original = "[assistant]: El contrato del proveedor está en la carpeta de compras.";
  const answer = "[assistant]: The signed agreement is in Procurement/2026/Final.pdf.";
  let mf: Miniflare;
  let db: D1Database;

  async function add(
    id: string,
    title: string,
    text: string,
    options: { owner?: string; seat?: string; tags?: string[] } = {},
  ) {
    const owner = options.owner ?? org;
    await insertConversation(
      db, id, owner, title, "test", options.tags ?? ["legal", "signed"], {},
      options.seat ?? null, options.seat ? "private" : "shared",
    );
    await insertChunks(db, [{
      id: `chk_${id}`,
      conversationId: id,
      organizationId: owner,
      chunkText: text,
      chunkSummary: summarizeChunk(text),
      startSequence: 1,
      endSequence: 1,
      vectorizeId: `vec_${id}`,
    }]);
  }

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "search-multilingual" },
    });
    db = await mf.getD1Database("DB");
    await applyAllMigrations(db);
    await db.prepare("INSERT INTO organizations (id, name) VALUES (?, 'Contracts'), ('org_else', 'Other')").bind(org).run();
    await add("conv_es", "Compras", original);
    await add("conv_en", "Atlas paperwork", answer);
    await add("conv_both", "Inbox", "[assistant]: Procurement sent a copy to the buyer.");
    await add("conv_private", "Atlas personal", "[assistant]: Private notes.", { seat: "seat_else" });
    await add("conv_foreign", "Atlas archive", "[assistant]: Another account.", { owner: "org_else" });
    await add("conv_project", "Beacon paperwork", "[assistant]: Different project.");
    await add("conv_tag", "Atlas draft", "[assistant]: Still unsigned.", { tags: ["legal"] });
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  // Only the original Spanish FTS query can find conv_es. The two vector
  // searches overlap on conv_both, and only the translation finds conv_en.
  function providers(translatedIds = ["conv_en", "conv_both"], rawTranslatedMatches?: unknown[]) {
    const translate = vi.fn(async (_input: unknown) => ({ translated_text: english }));
    const run = vi.fn(async (model: string, input: { text?: string | string[]; query?: string; contexts?: { text: string }[] }) => {
      if (model === "@cf/meta/m2m100-1.2b") return translate(input);
      if (model === RERANK_MODEL || model === MULTILINGUAL_MODEL) {
        return { response: input.contexts?.map((_, id) => ({ id, score: 0.4 })) };
      }
      if (model !== EMBEDDING_MODEL || !Array.isArray(input.text)) throw new Error("Unexpected model input");
      return { data: input.text.map((text) => [text === english ? 2 : text === spanish ? 1 : 0]) };
    });
    const query = vi.fn(async (vector: number[], _options: { filter: { organization_id: string; conversation_id?: string } }) => {
      if (vector[0] === 2 && rawTranslatedMatches) return { count: rawTranslatedMatches.length, matches: rawTranslatedMatches };
      const ids = vector[0] === 2 ? translatedIds : vector[0] === 1 ? ["conv_both"] : [];
      const matches = ids.map((id) => ({ id: `vec_${id}`, score: 0.9 }));
      return { count: matches.length, matches };
    });
    const env = {
      ...createMockEnv(db),
      AI: { run },
      VECTORIZE: { query },
      SEARCH_RELEVANCE_CHECK: "off",
    } as unknown as Env;
    return { env, translate, query, run };
  }

  it("adds the English answer verbatim, retains the Spanish keyword hit and merges overlapping vectors once", async () => {
    const { env, translate } = providers();
    // Disable presentation deduplication so it cannot hide a duplicate candidate.
    const results = await searchConversations(env, org, spanish, 10, undefined, undefined, undefined, undefined, false);
    expect(translate).toHaveBeenCalledExactlyOnceWith({ text: spanish, source_lang: "es", target_lang: "en" });
    expect(results.map((r) => r.conversation_id).sort()).toEqual(["conv_both", "conv_en", "conv_es"]);
    expect(results.find((r) => r.conversation_id === "conv_en")?.chunk_text).toBe(answer);
    expect(results.find((r) => r.conversation_id === "conv_es")?.chunk_text).toBe(original);
  });

  it("applies the organization, seat, project and all requested tags to translated candidates", async () => {
    // Simulate a stale vector even from another tenant. All four excluded
    // conversations otherwise match the scope except for one condition each.
    const { env, query } = providers(["conv_foreign", "conv_private", "conv_project", "conv_tag", "conv_en"]);
    const results = await searchConversations(
      env, org, spanish, 10, undefined, ["legal", "signed"], undefined, undefined, true, "Atlas", "seat_reader",
    );
    expect(results.map((r) => r.conversation_id)).toEqual(["conv_en"]);
    expect(query.mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of query.mock.calls) expect(options.filter.organization_id).toBe(org);
  });

  it("requests both filters on both vector searches and rejects same-account hits from other conversations", async () => {
    // The mock ignores filters. The original vector points at conv_both and
    // the translated vector includes a stale conv_project hit.
    const { env, query } = providers(["conv_project", "conv_en"]);
    const results = await searchConversations(env, org, spanish, 10, "conv_en");
    expect(query.mock.calls.map(([vector]) => vector[0]).sort()).toEqual([1, 2]);
    for (const [, { filter }] of query.mock.calls) {
      expect(filter).toMatchObject({ organization_id: org, conversation_id: "conv_en" });
    }
    expect(results.map((r) => r.conversation_id)).toEqual(["conv_en"]);
  });

  it.each([
    { problem: "null entry", matches: [null] },
    { problem: "missing ID", matches: [{ score: 0.95 }] },
    { problem: "out-of-range score", matches: [{ id: "vec_conv_en", score: 100 }] },
    {
      problem: "excess results",
      matches: [
        ...Array.from({ length: 100 }, (_, i) => ({ id: `vec_stale_${i}`, score: 0.9 })),
        { id: "vec_conv_en", score: 0.9 },
      ],
    },
  ])("keeps native keyword and semantic results despite a malformed translation lookup ($problem)", async ({ matches }) => {
    const { env, query } = providers([], matches);
    const results = await searchConversations(env, org, spanish, 10);
    expect(query.mock.calls.some(([vector]) => vector[0] === 2)).toBe(true);
    expect(results.map((r) => r.conversation_id).sort()).toEqual(["conv_both", "conv_es"]);
  });

  it("keeps the original relevance query and skips BGE-M3 when every translated candidate is hidden", async () => {
    const { env, query, run } = providers(["conv_private", "conv_foreign"]);
    delete env.SEARCH_RELEVANCE_CHECK;
    const results = await searchConversations(env, org, spanish, 10);
    expect(query.mock.calls.some(([vector]) => vector[0] === 2)).toBe(true);
    expect(results.map((r) => r.conversation_id).sort()).toEqual(["conv_both", "conv_es"]);
    expect(run.mock.calls.some(([model]) => model === MULTILINGUAL_MODEL)).toBe(false);
    const checks = run.mock.calls.filter(([model]) => model === RERANK_MODEL);
    expect(checks.map(([, input]) => input.query)).toEqual([spanish]);
  });

  it("keeps both native retrieval paths when translation is switched off", async () => {
    const { env, translate, query } = providers();
    const disabled = { ...env, SEARCH_TRANSLATION: "off" };
    const results = await searchConversations(disabled, org, spanish, 10);
    expect(translate).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.conversation_id).sort()).toEqual(["conv_both", "conv_es"]);
  });
});
