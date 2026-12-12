const REDACTED = "[REDACTED]";

// --- Pattern definitions ---

// Generic high-entropy tokens: hex ≥32 chars, base64-ish ≥40 chars.
//
// These deliberately do NOT use \b as the leading boundary. `_` is a word
// character, so \b never fires between an underscore and the run that
// follows it — which means a `<prefix>_<secret>` token (the convention most
// vendors use: vcp_, dop_v1_, neon_, fly_, …) had its entire secret body
// skipped by the generic net unless the exact prefix was enumerated in
// PROVIDER_KEYS below. A `-` prefix was never affected, since `-` is a
// non-word character and \b fires normally there.
//
// Using an explicit "not preceded/followed by a character from this
// alphabet" lookaround keeps the original mid-word protection (a hex run
// inside a longer alphanumeric string still won't match) while letting `_`
// and other separators act as token delimiters.
//
// Every open-ended repeat here is written `[…]{n}[…]*`, never `[…]{n,}`
// (engram#814): the same matches, but V8 overflows its stack on a
// `{n,}` run of a few million characters, such as an attached file.
// The same goes for detect.ts, the SDK's vault.ts and both copies of
// the binary-payload stripper. (Text reaches the redactor already
// bounded to 100,000 characters; the strippers see it whole.)
const HEX_TOKEN = /(?<![A-Za-z0-9])[0-9a-fA-F]{32}[0-9a-fA-F]*(?![A-Za-z0-9])/g;
const BASE64_TOKEN = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40}[A-Za-z0-9+/]*={0,2}(?![A-Za-z0-9+/])/g;

// Provider API keys — each has a distinctive prefix
const PROVIDER_KEYS = [
  // OpenAI. Project, service-account and admin keys carry a second
  // hyphenated segment, which the legacy pattern's [A-Za-z0-9] run stopped
  // at — so the most common current format was stored verbatim (engram#455).
  /\bsk-(proj|svcacct|admin)-[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*\b/g,
  /\bsk-[A-Za-z0-9]{20}[A-Za-z0-9]*\b/g,
  // Anthropic
  /\bsk-ant-[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*\b/g,
  // AWS
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bASIA[0-9A-Z]{16}\b/g,
  // Google / Gemini API keys (AIza + 35 chars) — a notable prior gap given
  // Engram's own users connect Gemini clients.
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Google OAuth refresh tokens (1//…) and access tokens (ya29.…). Both
  // contain '-' and '_', which keeps them out of the base64 net below.
  /\b1\/\/[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*/g,
  /\bya29\.[A-Za-z0-9_-]{30}[A-Za-z0-9_-]*/g,
  // GitHub
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}[A-Za-z0-9]*\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30}[A-Za-z0-9_]*\b/g,
  // GitLab: personal, pipeline-trigger, runner, deploy, feed, service-account,
  // OAuth-app and agent tokens share one prefix convention.
  /\bgl(pat|ptt|rt|dt|ft|soat|oas|agent)-[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*\b/g,
  // Stripe
  /\b[rs]k_(test|live)_[A-Za-z0-9]{10}[A-Za-z0-9]*\b/g,
  // Cloudflare
  /\bcfk_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g,
  // Supabase
  /\bsbp_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g,
  // Slack
  /\bxox[bpras]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*\b/g,
  /\bxapp-[A-Za-z0-9-]{10}[A-Za-z0-9-]*\b/g,
  // Hugging Face
  /\bhf_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g,
  // npm
  /\bnpm_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g,
  // Vercel (account/access tokens). Older Vercel tokens are bare 24-char
  // alphanumeric strings with no prefix — those are indistinguishable from
  // ordinary identifiers and are not matched here.
  /\bvcp_[A-Za-z0-9]{20}[A-Za-z0-9]*\b/g,
  // Sendgrid
  /\bSG\.[A-Za-z0-9_-]{22}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{22}[A-Za-z0-9_-]*\b/g,
  // Twilio
  /\bSK[0-9a-fA-F]{32}\b/g,
];
const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._~+/=-]{20}[A-Za-z0-9._~+/=-]*/g;

// Connection strings (postgres, mysql, redis, mongodb, amqp)
const CONNECTION_STRING =
  /\b(postgres|postgresql|mysql|redis|rediss|mongodb|mongodb\+srv|amqp|amqps):\/\/[^\s"'`]+/gi;

// Credentials embedded in any other URL (https://user:token@host/…): git
// remotes, private registries, proxies. The db-scheme list above redacts
// the whole string; here only the user:password pair goes, so the host and
// path stay readable in the memory (engram#455). The username goes too,
// because for several services it IS the key.
const URL_BASIC_AUTH = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+:[^\s/@]+)@/gi;

// Private keys (PEM blocks)
const PRIVATE_KEY =
  /-----BEGIN\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g;

// Key=value assignments where key suggests a secret
// Allows prefixes like DB_PASSWORD, STRIPE_SECRET, etc.
const SECRET_ASSIGNMENT =
  /\b\w*(password|passwd|secret|token|api_key|apikey|api[-_]?secret|private[-_]?key|access[-_]?key|auth[-_]?token|client[-_]?secret|signing[-_]?key|encryption[-_]?key|jwt[-_]?secret)\s*[:=]\s*["']?[^\s"']{8}[^\s"']*["']?/gi;

// PII patterns
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2}[A-Z]*\b/gi;
const PHONE = /(\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const CREDIT_CARD = /\b(?:\d[ -]*?){13,19}\b/g;

// JWTs (three base64url segments separated by dots)
const JWT = /\beyJ[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\b/g;

// A refused write needs stronger evidence than a redaction. Names, assignments,
// PII, commit hashes and database URLs without credentials are common in notes.
// Copy the global patterns once without /g so test() never carries lastIndex
// across fields, requests or retries.
const CREDENTIAL_PATTERNS = [
  ...PROVIDER_KEYS,
  /\bengram_sk_live_[A-Za-z0-9_-]{32}/,
  /\bAuthorization[ \t]*:[ \t]*Bearer[ \t]+[A-Za-z0-9._~+/=-]{20}/i,
  JWT,
  PRIVATE_KEY,
  URL_BASIC_AUTH,
].map((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")));

export function containsCredential(text: string): boolean {
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

export interface RedactResult {
  text: string;
  redactionCount: number;
}

/**
 * Redact secrets, credentials, and PII from text.
 * Returns the cleaned text and a count of redactions applied.
 */
export function redact(input: string): RedactResult {
  let text = input;
  let count = 0;

  function apply(pattern: RegExp) {
    text = text.replace(pattern, () => {
      count++;
      return REDACTED;
    });
  }

  // Order matters — specific patterns first, then generic

  // 1. PEM private keys (multi-line)
  apply(PRIVATE_KEY);

  // 2. Provider-specific API keys
  for (const pat of PROVIDER_KEYS) {
    apply(pat);
  }
  apply(BEARER_TOKEN);

  // 3. JWTs
  apply(JWT);

  // 4. Connection strings
  apply(CONNECTION_STRING);

  // 4b. user:password@ inside any other URL — the credential only
  text = text.replace(URL_BASIC_AUTH, (_m: string, scheme: string) => {
    count++;
    return `${scheme}${REDACTED}@`;
  });

  // 5. Secret assignments (password=..., token:..., etc.)
  apply(SECRET_ASSIGNMENT);

  // 6. PII
  apply(SSN);
  apply(CREDIT_CARD);
  apply(EMAIL);
  apply(PHONE);

  // 7. Generic high-entropy tokens (last — catches stragglers)
  apply(HEX_TOKEN);
  apply(BASE64_TOKEN);

  return { text, redactionCount: count };
}

/**
 * Redact an array of message contents in place.
 * Returns total redaction count across all messages.
 */
export function redactMessages<T extends { content: string }>(
  messages: T[]
): { messages: T[]; totalRedactions: number } {
  let total = 0;
  const redacted = messages.map((m) => {
    const result = redact(m.content);
    total += result.redactionCount;
    return { ...m, content: result.text };
  });
  return { messages: redacted, totalRedactions: total };
}
