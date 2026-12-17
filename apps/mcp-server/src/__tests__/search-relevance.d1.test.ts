import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildBench, formatReport, runBench, scoreCase, summarize, type Bench, type CaseOutcome } from "./search-bench/harness.js";
import { QUERIES } from "./search-bench/corpus.js";
import { MULTILINGUAL_QUERIES } from "./search-bench/multilingual.js";
import { translationSource } from "../services/search-translation.js";

/**
 * Search relevance benchmark (engram#758): the real search over a fixed
 * corpus, with labelled queries. `pnpm bench:search` prints the full report.
 * The assertions are a floor under today's numbers, so a ranking change that
 * makes search worse fails here. What it cannot tell you: anything about an
 * index of real size.
 *
 * A query with no answer still returns a page (ranking always finds a
 * nearest text); the relevance check labels that page instead of emptying
 * it, because the model behind it is sometimes wrong about a real answer.
 * The benchmark replays that model's recorded scores.
 */
describe("search relevance benchmark (engram#758)", () => {
  let bench: Bench;
  let outcomes: CaseOutcome[];

  beforeAll(async () => {
    bench = await buildBench();
    outcomes = await runBench(bench);
    if (process.env.BENCH_REPORT) console.log("\n" + formatReport(outcomes) + "\n");
  }, 120_000);

  afterAll(async () => {
    await bench?.dispose();
  });

  it("runs every labelled query", () => {
    expect(outcomes).toHaveLength(QUERIES.length);
    expect(QUERIES.filter((q) => translationSource(q.query))).toEqual([]);
  });

  it("finds English memories from other languages, including mixed questions", async () => {
    const before: CaseOutcome[] = [];
    const after: CaseOutcome[] = [];
    for (const q of MULTILINGUAL_QUERIES) {
      expect(translationSource(q.query), q.id).toBe(q.language === "mixed" ? "es" : q.language);
      before.push(scoreCase(q, await bench.search(q, { translationOff: true })));
      const results = await bench.search(q);
      expect(results.every((r) => r.match !== undefined), q.id).toBe(true);
      expect(results.map((r) => r.score)).toEqual(results.map((r) => r.score).sort((a, b) => b - a));
      after.push(scoreCase(q, results));
      if (q.relevant.length) {
        const one = await bench.search(q, { limit: 1, snippetChars: 5 });
        expect(one, q.id).toHaveLength(1);
        expect(q.relevant.flat(), q.id).toContain(one[0].conversation_id);
      }
    }
    if (process.env.BENCH_REPORT) {
      console.log("Multilingual baseline", summarize(before));
      console.log(formatReport(after));
    }
    expect(after.filter((r) => r.groups > 0 && r.rank !== 1).map((r) => r.id)).toEqual([]);
    expect(summarize(after)).toMatchObject({ recall: 1, duplicates: 0, noAnswerFlagged: 1 });
    // The French lodging paraphrase can still be labelled weak.
    expect(summarize(after).relevantWeak).toBeLessThanOrEqual(1);
  }, 30_000);

  // Stage 2 put the answer second on four queries (28/32 first). Tool
  // output is the right answer on some of these, a distraction on others.
  it("puts a relevant result first for every answerable query", () => {
    expect(outcomes.filter((o) => o.groups > 0 && o.rank !== 1).map((o) => o.id)).toEqual([]);
  });

  it("finds everything there is to find within the page", () => {
    expect(summarize(outcomes).recall).toBe(1);
  });

  it("never returns the same text twice", () => {
    expect(summarize(outcomes).duplicates).toBe(0);
  });

  it("can return just the best result even with very short snippets", async () => {
    const misses: string[] = [];
    for (const q of QUERIES.filter((q) => q.relevant.length > 0)) {
      const rows = await bench.search(q, { limit: 1, snippetChars: 5 });
      if (rows.length !== 1 || !q.relevant.flat().includes(rows[0].conversation_id)) misses.push(q.id);
    }
    expect(misses).toEqual([]);
  });

  it("finds the names and error code by keyword alone, including text in the bucket", async () => {
    for (const q of QUERIES.filter((q) => q.scenario === "keyword")) {
      const [first] = await bench.search(q, { keywordOnly: true });
      expect(q.relevant.flat(), q.id).toContain(first?.conversation_id);
      expect(first.chunk_text.toLowerCase()).toContain(q.query.split(" ").at(-1)!.toLowerCase());
    }
  });

  // The relevance check, measured: 10 of the 12 no-answer pages flagged, the
  // other two held back by a near miss (a real tax conversation) and a title
  // match. One real answer is labelled weak and its page flagged: sem-portugal,
  // which shares no wording with its answer. That is why weak results are
  // labelled and not dropped.
  it("says so when nothing saved answers the query", () => {
    expect(summarize(outcomes).noAnswerFlagged).toBeGreaterThanOrEqual(0.8);
  });

  it("almost never calls a real answer weak", () => {
    const s = summarize(outcomes);
    expect(s.relevantWeak).toBeLessThanOrEqual(1);
    expect(s.answerableFlagged).toBeLessThanOrEqual(1);
  });

  it("returns every result the ranking chose, labelled or not", () => {
    const s = summarize(outcomes);
    expect(s.noAnswerReturned).toBeGreaterThan(0);
    expect(s.recall).toBe(1);
  });
});
