import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expandSearch, EXPANSION_BUDGET_MS, TRANSLATION_MODEL, translationSource } from "../services/search-translation.js";
import type { Env } from "../types.js";

describe("translationSource", () => {
  it.each([
    ["es", "¿Quién escribió el resumen de la junta?"],
    ["es", "que dijo mi jefe del pull request"],
    ["es", "Co\u0301mo recupero un backup de Stripe?"],
    ["pt", "Quando eu marquei a reunião?"],
    ["pt", "como faco o deploy"],
    ["pt", "Onde fica a loja?"],
    ["pt", "Qual é a senha?"],
    ["fr", "Quel était mon premier choix ?"],
    ["fr", "Comment annuler le vol ?"],
    ["de", "Wie viel kostet der Versand?"],
    ["de", "Was haben wir bestellt?"],
    ["ja", "支払いの期限はいつ？"],
    ["zh", "这张票多少钱？"],
    ["zh", "誰發了這封郵件？"],
    ["ko", "회의는 언제였지?"],
  ])("recognizes %s in %s", (source, query) => {
    expect(translationSource(query)).toBe(source);
  });

  it.each([
    "", "    ", "What did José say about Québec?", "Was he fighting in the war?",
    "Who translated ¿Dónde está la biblioteca?", "comment on pull request", "GitHub comment on PR #4",
    "João da Silva", "Como Park", "Château de la Loire", "München", "東京駅", "김지훈", "陳小明",
    '"qué dijo"', "https://example.com/qué", "¿qué dijo?\nSELECT * FROM notes",
    "grep -i qué archivo", "const label = 'dónde';", "qué_dijo.ts", "SELECT * FROM files WHERE nombre = 'quién'",
    "¿Qué dice el log de getSession?", "¿Dónde usamos getSession?", "¿Qué pasó con #7429?",
  ])("abstains on %j", (query) => {
    expect(translationSource(query)).toBeUndefined();
  });
});

const original = "¿Cuándo vence el contrato de Lirio?";
const translated = "When does the Lirio contract expire?";
const binding = (run: () => unknown) => ({ run: vi.fn(run) }) as unknown as Env["AI"];
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("expandSearch", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends the original question once and retrieves using the trimmed English translation", async () => {
    vi.useFakeTimers();
    const AI = binding(async () => ({ translated_text: `  ${translated}\n` }));
    const retrieve = vi.fn(async (text: string, expired: () => boolean) => ({ text, expired: expired() }));
    const result = await expandSearch({ AI }, original, retrieve);
    expect(AI.run).toHaveBeenCalledExactlyOnceWith(TRANSLATION_MODEL, {
      text: original, source_lang: "es", target_lang: "en",
    });
    expect(retrieve).toHaveBeenCalledOnce();
    expect(result).toEqual({ text: translated, results: { text: translated, expired: false } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("avoids both provider and lookup calls when disabled, uncertain, or given an oversized query", async () => {
    const AI = binding(async () => ({ translated_text: translated }));
    const retrieve = vi.fn();
    expect(await expandSearch({ AI, SEARCH_TRANSLATION: " OFF\n" }, original, retrieve)).toBeUndefined();
    expect(await expandSearch({ AI }, "When is the next payment?", retrieve)).toBeUndefined();
    expect(await expandSearch({ AI }, original.repeat(40), retrieve)).toBeUndefined();
    expect(AI.run).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("ignores missing, malformed, empty, unchanged, and oversized answers", async () => {
    const retrieve = vi.fn();
    for (const answer of [
      null, undefined, {}, { response: translated }, { translated_text: null }, { translated_text: [translated] },
      { translated_text: "  " }, { translated_text: "… 123" }, { translated_text: ` ${original.toUpperCase()} ` },
      { translated_text: translated.repeat(50) },
    ]) {
      expect(await expandSearch({ AI: binding(async () => answer) }, original, retrieve)).toBeUndefined();
    }
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("keeps questions, translations and provider errors out of logs on both success and failure", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const)
      .map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const fail = () => { throw new Error(`sensitive diagnostics: ${original} -> ${translated}`); };
    const retrieve = vi.fn(async () => ["ok"]);
    for (const run of [fail, async () => fail()]) {
      expect(await expandSearch({ AI: binding(run) }, original, retrieve)).toBeUndefined();
    }
    expect(retrieve).not.toHaveBeenCalled();
    const AI = binding(async () => ({ translated_text: translated }));
    expect(await expandSearch({ AI }, original, async () => fail())).toBeUndefined();
    expect((await expandSearch({ AI }, original, retrieve))?.results).toEqual(["ok"]);
    const contents = inspect(logs.flatMap((log) => log.mock.calls), { depth: null });
    expect(contents).not.toMatch(/Lirio|contrato|contract expire|sensitive diagnostics/);
  });

  it("never starts retrieval for a translation arriving after the deadline", async () => {
    vi.useFakeTimers();
    const AI = binding(async () => {
      await delay(EXPANSION_BUDGET_MS + 1);
      return { translated_text: translated };
    });
    const retrieve = vi.fn();
    const expansion = expandSearch({ AI }, original, retrieve);
    await vi.advanceTimersByTimeAsync(EXPANSION_BUDGET_MS);
    expect(await expansion).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(retrieve).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares one deadline with retrieval so a late embedding can skip the index lookup", async () => {
    vi.useFakeTimers();
    const AI = binding(async () => {
      await delay(EXPANSION_BUDGET_MS - 10);
      return { translated_text: translated };
    });
    const lookup = vi.fn();
    const retrieve = vi.fn(async (_text: string, expired: () => boolean) => {
      await delay(20);
      if (!expired()) lookup();
      return ["late"];
    });
    const expansion = expandSearch({ AI }, original, retrieve);
    await vi.advanceTimersByTimeAsync(EXPANSION_BUDGET_MS - 1);
    expect(retrieve).toHaveBeenCalledOnce();
    const expired = retrieve.mock.calls[0][1];
    expect(expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(expired()).toBe(true);
    expect(await expansion).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10);
    expect(lookup).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
