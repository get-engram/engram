import { afterEach, describe, expect, it, vi } from "vitest";
import { searchChunksFts } from "@getengram/db";
import { MULTILINGUAL_MODEL, RERANK_MODEL } from "../services/relevance-check.js";
import { TRANSLATION_MODEL } from "../services/search-translation.js";
import { searchConversations } from "../services/search.js";
import type { Env } from "../types.js";
import { createMockD1, createMockEnv } from "./helpers.js";

vi.mock("@getengram/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@getengram/db")>()),
  searchChunksFts: vi.fn(),
}));

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open };
}

describe("independent keyword and semantic search", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(searchChunksFts).mockReset();
  });

  it("starts Vectorize after embedding while keyword search is still pending", async () => {
    const embedding = gate();
    const keywords = gate();
    const keywordStarted = gate();
    const vectorStarted = gate();
    const run = vi.fn(async () => {
      await embedding.ready;
      return { data: [[0.25, 0.75]] };
    });
    const query = vi.fn(async () => {
      vectorStarted.open();
      return { matches: [] };
    });
    vi.mocked(searchChunksFts).mockImplementationOnce(async () => {
      keywordStarted.open();
      await keywords.ready;
      return { results: [] };
    });
    const env = { DB: createMockD1(), AI: { run }, VECTORIZE: { query } } as unknown as Env;
    const result = searchConversations(env, "org_1", "bird sightings", 5, "conv_1");
    await keywordStarted.ready;
    expect(run).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();

    // No timer or latency threshold. Only the start of Vectorize lets
    // the pending keyword search finish.
    embedding.open();
    await vectorStarted.ready;
    keywords.open();
    expect(await result).toEqual([]);
    expect(query).toHaveBeenCalledWith([0.25, 0.75], {
      topK: 15,
      filter: { organization_id: "org_1", conversation_id: "conv_1" },
      returnMetadata: "all",
    });
    expect(searchChunksFts).toHaveBeenCalledWith(env.DB, "bird sightings", "org_1", 15, "conv_1");
  });

  it.each(["embedding", "vectorize"] as const)("keeps keyword hits and logs no private text on %s failure", async (stage) => {
    const db = createMockD1();
    await db.prepare("INSERT INTO conversations (id, organization_id, title, tags, updated_at) VALUES (?,?,?,?,?)")
      .bind("conv_1", "org_1", "Birds", "[]", "2026-01-01").run();
    await db.prepare(
      "INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id) VALUES (?,?,?,?,?,?,?)",
    ).bind("chk_1", "conv_1", "org_1", "a kestrel", 1, 1, "vec_1").run();
    vi.mocked(searchChunksFts).mockResolvedValueOnce({ results: [{ chunk_id: "chk_1", rank: -1 }] });
    const env = createMockEnv(db) as unknown as Env;
    env.SEARCH_RELEVANCE_CHECK = "off";
    const query = "private kestrel query";
    const failure = new Error(`provider echoed: ${query}`);
    if (stage === "embedding") vi.mocked(env.AI.run).mockRejectedValueOnce(failure);
    else vi.mocked(env.VECTORIZE.query).mockRejectedValueOnce(failure);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const results = await searchConversations(env, "org_1", query, 5);
    expect(results.map((r) => r.chunk_id)).toEqual(["chk_1"]);
    expect(env.VECTORIZE.query).toHaveBeenCalledTimes(stage === "embedding" ? 0 : 1);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]).toEqual([expect.stringContaining(stage)]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private kestrel");
    expect(JSON.stringify(log.mock.calls)).not.toContain("provider echoed");
  });
});

describe("multilingual search deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(searchChunksFts).mockReset();
  });

  async function startSearch(translation: "slow" | "stalled", relevance = "on") {
    vi.useFakeTimers();
    const db = createMockD1();
    for (const [id, text] of [["es", "Nuestro tren sale a las ocho."], ["en", "The train leaves at eight."]]) {
      await db.prepare("INSERT INTO conversations (id, organization_id, title, tags) VALUES (?,?,?,?)")
        .bind(id, "org_1", "Travel", "[]").run();
      await db.prepare(
        "INSERT INTO conversation_chunks (id, conversation_id, organization_id, chunk_text, start_sequence, end_sequence, vectorize_id) VALUES (?,?,?,?,?,?,?)",
      ).bind(`chk_${id}`, id, "org_1", text, 1, 1, `vec_${id}`).run();
    }
    const english = "When does our train leave?";
    const translate = vi.fn(() => new Promise<{ translated_text: string }>((resolve) => {
      if (translation === "slow") setTimeout(() => resolve({ translated_text: english }), 2_200);
    }));
    const check = vi.fn((_model: string) => new Promise<never>(() => {}));
    const run = async (model: string, input: { text: string[] }) => {
      if (model === TRANSLATION_MODEL) return translate();
      if (model === RERANK_MODEL || model === MULTILINGUAL_MODEL) return check(model);
      return { data: [[input.text[0] === english ? 1 : 0]] };
    };
    // The Spanish vector lookup always succeeds immediately. Only the
    // translated query can retrieve the English passage, 300 ms later.
    const query = vi.fn(async ([translated]: number[]) => {
      if (translated) await new Promise<void>((resolve) => setTimeout(resolve, 300));
      return { matches: [{ id: translated ? "vec_en" : "vec_es", score: 0.95 }] };
    });
    vi.mocked(searchChunksFts).mockResolvedValueOnce({ results: [] });
    const env = {
      DB: db, AI: { run }, VECTORIZE: { query }, SEARCH_RELEVANCE_CHECK: relevance, SEARCH_TRANSLATION: "on",
    } as unknown as Env;
    const finished = vi.fn();
    void searchConversations(env, "org_1", "¿Cuándo sale nuestro tren?", 5)
      .then((rows) => finished(rows.map((r) => r.chunk_id).sort()));
    return { check, finished, query, translate };
  }

  it("keeps a translated vector hit at 2.5 s and limits both hanging checks to the remaining 700 ms", async () => {
    const { check, finished } = await startSearch("slow");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(check).toHaveBeenCalledWith(RERANK_MODEL);
    expect(check).toHaveBeenCalledWith(MULTILINGUAL_MODEL);
    await vi.advanceTimersByTimeAsync(699);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(["chk_en", "chk_es"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the 2 s translation deadline when relevance checks are disabled", async () => {
    const { query, check, finished, translate } = await startSearch("slow", "off");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(translate).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(["chk_es"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(query).toHaveBeenCalledOnce();
    expect(check).not.toHaveBeenCalled();
  });

  it("returns native hits at 3.2 s without starting a relevance check if translation never answers", async () => {
    const { check, finished, translate } = await startSearch("stalled");
    await vi.advanceTimersByTimeAsync(3_199);
    expect(translate).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(["chk_es"]);
    expect(check).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
