import { afterEach, describe, expect, it, vi } from "vitest";
import { searchChunksFts } from "@getengram/db";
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
