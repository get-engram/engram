import type { Env } from "../types.js";
import { literalLookup } from "./search-evidence.js";

export const TRANSLATION_MODEL = "@cf/meta/m2m100-1.2b";
// Translation, embedding and index lookup share this allowance. Callers
// can lend it time that would otherwise go to optional relevance checks.
export const EXPANSION_BUDGET_MS = 2_000;
const MAX_QUERY = 384;
type Language = "es" | "pt" | "fr" | "de" | "ja" | "zh" | "ko";

/**
 * Only expand natural-language questions with a clear source language.
 * Short names and technical phrases are particularly hard to classify.
 * A miss here still gets the normal keyword + semantic search.
 */
export function translationSource(query: string): Language | undefined {
  if (query.length > MAX_QUERY || literalLookup(query)) return;
  const s = query.trim().normalize("NFC").toLowerCase();
  if (
    /[\n\r{}<>=;@]|https?:/u.test(s) ||
    /^(?:grep|rg|git|npm|pnpm|curl|select|update|delete|insert)\b/.test(s) ||
    /^(?:what|why|where|when|which|how|who|did|does|is|can|should|could|will|was (?:it|the|my|our|a|i|he|she))\b/.test(s)
  ) return;

  // Names alone in these scripts are common in English searches too.
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s))
    return /どう|いつ|どこ|どれ|どの|何|なに|いくら|誰|なぜ|ですか|だっけ|[？?]$/u.test(s) ? "ja" : undefined;
  if (/\p{Script=Hangul}/u.test(s))
    return /얼마|어디|왜|어떻게|언제|무엇|뭘|누가|인가요|했지|[？?]$/u.test(s) ? "ko" : undefined;
  if (/\p{Script=Han}/u.test(s))
    return /什么|什麼|多少|怎么|怎麼|哪|谁|誰|吗|嗎|何时|何時|几时|幾時/u.test(s) ? "zh" : undefined;

  const words = s.match(/\p{L}+/gu) ?? [];
  if (words.length < 2) return;
  const has = (pattern: RegExp) => words.some((word) => pattern.test(word));
  if (s.startsWith("¿") || has(/^(qué|cuál|cuáles|quién|quiénes|dónde|cuándo|cómo|cuánt[oa]s?|donde|cuando|cuanto|quien)$/)) return "es";
  if (has(/^(qual|quais|onde|quanto|cadê|quê|quando|quem|como|que)$/) &&
      (has(/^(o|pra|em|ela|foi|uma|da|do|faço|meu|minha|isto|vocês|eu|nosso|é|fica)$/) || /[ãõç]/.test(s))) return "pt";
  if (has(/^(quoi|qui|quels?|quelles?|quand|comment|où|pourquoi|combien)$/) &&
      has(/^(est|je|mon|ma|mes|ça|les|le|la|pour|du|des|nous|ai|avec|j)$/)) return "fr";
  if (has(/^(was|wie|wo|welche[srmn]?|wer|wann|warum|wieso)$/) &&
      has(/^(ist|hat|ich|das|wir|der|die|den|war|haben|sie|uns|mein|meine|du|wird|kann)$/)) return "de";
  if (has(/^(como|que|cual|cuales|cuantos|cuantas)$/) &&
      has(/^(hicimos|era|hago|fue|la|el|de|dijo|decidimos|cuesta|va|mi|me|mis|se|es|los|las|en)$/)) return "es";
}

/** No query, translation, or raw provider error is logged or persisted. */
export async function expandSearch<T>(
  env: Pick<Env, "AI" | "SEARCH_TRANSLATION">,
  query: string,
  retrieve: (text: string, expired: () => boolean) => Promise<T>,
  budgetMs = EXPANSION_BUDGET_MS,
): Promise<{ text: string; results: T } | undefined> {
  if (env.SEARCH_TRANSLATION?.trim().toLowerCase() === "off") return;
  const source = translationSource(query);
  if (!source) return;

  const started = Date.now();
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => { expired = true; resolve(undefined); }, budgetMs);
  });
  async function run() {
    const response = await env.AI.run(TRANSLATION_MODEL, {
      text: query, source_lang: source, target_lang: "en",
    });
    if (expired || !response || !("translated_text" in response)) return;
    const value = response.translated_text;
    if (typeof value !== "string" || value.length > MAX_QUERY * 2) return;
    const text = value.trim();
    if (!/\p{L}/u.test(text) || text.toLowerCase() === query.trim().toLowerCase()) return;
    return { text, results: await retrieve(text, () => expired) };
  }
  try {
    const result = await Promise.race([run(), deadline]);
    console.log(`[search] translation ${JSON.stringify({
      outcome: expired ? "timeout" : result ? "complete" : "skipped", ms: Date.now() - started,
    })}`);
    return result;
  } catch {
    console.warn("[search] translation unavailable");
    return;
  } finally {
    clearTimeout(timer);
  }
}
