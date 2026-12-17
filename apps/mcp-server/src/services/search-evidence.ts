/** Match whole words. Fold accents on Latin letters, but preserve marks
 *  that distinguish words in other scripts. */
export function words(text: string): string[] {
  const folded = text.toLowerCase().normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1");
  return folded.normalize("NFC").match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
}

// Measure the contents of each message, not just the first role. A file
// listing often starts with a short request and ends with "Done". An
// unmarked continuation of a long message has no known role.
function spans(text: string) {
  const parts = text.split(/^\[(user|assistant|tool|system)\]: /gm);
  let toolChars = 0;
  const user: string[] = [];
  const assistant: string[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i + 1];
    if (parts[i] === "tool") toolChars += body.length;
    if (parts[i] === "user") user.push(body);
    if (parts[i] === "assistant") assistant.push(body);
  }
  return { mostlyTool: toolChars > text.length / 2, user, assistant };
}

/** Preserve exact lookups for paths, quoted strings, symbols and raw logs. */
export function literalLookup(query: string): boolean {
  return /["`_/#\\]|\b(?:logs?|output|trace|stderr|stdout)\b|\w\.\w/i.test(query) || /[a-z][A-Z]/.test(query);
}

export type Contest = "coverage" | "discussion";

/** A tool result can be the only answer. Move it down one place only
 *  with independent evidence for the other text (engram#758). */
export function preferRunnerUp(
  contest: Contest,
  query: string,
  terms: string[],
  first: string,
  second: string,
): boolean {
  const lead = spans(first);
  if (!lead.mostlyTool) return false;

  const numbers = words(query).filter((t) => /\p{N}/u.test(t));
  const coverage = (text: string) => {
    const tokens = new Set(words(text));
    return terms.filter((term) => tokens.has(term)).length;
  };

  // When neither text matched the whole keyword query, distinct words
  // can break a semantic tie. The better match can itself be tool output.
  if (contest === "coverage") {
    const tokens = new Set(words(second));
    const hits = terms.filter((t) => tokens.has(t)).length;
    return hits >= 2 && hits > coverage(first) && numbers.every((t) => tokens.has(t));
  }

  // The closest semantic result lost to a log matching both lists. Look
  // for the same kind of user question and an answer with shared vocabulary.
  // A discussion that merely mentions one word of a long query isn't enough.
  const cue = query.trim().match(/^(why|how(?=\s+(?:do|does|did|can|should|to|is|are)\b))\b/i)?.[1];
  if (!cue || coverage([...lead.user, ...lead.assistant].join(" ")) > 0) return false;
  const next = spans(second);
  if (next.mostlyTool || !next.user.some((s) => words(s)[0] === cue.toLowerCase())) return false;
  const answers = next.assistant.join(" ");
  const spoken = new Set(words([...next.user, answers].join(" ")));
  return coverage(answers) > 0 &&
    terms.filter((t) => spoken.has(t)).length >= terms.length / 2 &&
    numbers.every((t) => spoken.has(t));
}
