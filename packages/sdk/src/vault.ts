/**
 * Client-side secrets vault: detect, encrypt, and tokenize secrets
 * before they leave the client. Zero-knowledge — the server never
 * sees plaintext secrets.
 *
 * Uses Web Crypto API (AES-256-GCM) — works in Node 18+, browsers,
 * and Cloudflare Workers.
 */

// ── Types ──

export interface VaultConfig {
  /** Base64-encoded AES-256 key (32 bytes → 44 base64 chars) */
  encryptionKey: string;
}

export interface VaultEntry {
  id: string;
  encrypted_value: string;
  iv: string;
  secret_type: string;
}

export interface ProcessedContent {
  content: string;
  vaultEntries: VaultEntry[];
}

// ── Secret Detection (self-contained — mirrors server-side patterns) ──

type SecretType =
  | "private_key"
  | "api_key"
  | "jwt"
  | "connection_string"
  | "secret_assignment"
  | "ssn"
  | "credit_card"
  | "email"
  | "phone"
  | "token";

interface DetectedSecret {
  type: SecretType;
  value: string;
  start: number;
  end: number;
}

const PATTERNS: Array<[RegExp, SecretType]> = [
  // PEM private keys
  [/-----BEGIN\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, "private_key"],
  // Provider API keys
  [/\bsk-[A-Za-z0-9]{20}[A-Za-z0-9]*\b/g, "api_key"],
  [/\bsk-ant-[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*\b/g, "api_key"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "api_key"],
  [/\bASIA[0-9A-Z]{16}\b/g, "api_key"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}[A-Za-z0-9]*\b/g, "api_key"],
  [/\b[rs]k_(test|live)_[A-Za-z0-9]{10}[A-Za-z0-9]*\b/g, "api_key"],
  [/\bcfk_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g, "api_key"],
  [/\bsbp_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g, "api_key"],
  [/\bxox[bpras]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*\b/g, "api_key"],
  [/\bnpm_[A-Za-z0-9]{30}[A-Za-z0-9]*\b/g, "api_key"],
  [/\bSG\.[A-Za-z0-9_-]{22}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{22}[A-Za-z0-9_-]*\b/g, "api_key"],
  [/\bSK[0-9a-fA-F]{32}\b/g, "api_key"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{20}[A-Za-z0-9._~+/=-]*/g, "api_key"],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\b/g, "jwt"],
  // Connection strings
  [/\b(postgres|postgresql|mysql|redis|rediss|mongodb|mongodb\+srv|amqp|amqps):\/\/[^\s"'`]+/gi, "connection_string"],
  // Secret assignments
  [/\b\w*(password|passwd|secret|token|api_key|apikey|api[-_]?secret|private[-_]?key|access[-_]?key|auth[-_]?token|client[-_]?secret|signing[-_]?key|encryption[-_]?key|jwt[-_]?secret)\s*[:=]\s*["']?[^\s"']{8}[^\s"']*["']?/gi, "secret_assignment"],
  // PII
  [/\b\d{3}-\d{2}-\d{4}\b/g, "ssn"],
  [/\b(?:\d[ -]*?){13,19}\b/g, "credit_card"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2}[A-Z]*\b/gi, "email"],
  [/(\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "phone"],
  // Generic high-entropy tokens (last)
  [/\b[0-9a-fA-F]{32}[0-9a-fA-F]*\b/g, "token"],
  [/\b[A-Za-z0-9+/]{40}[A-Za-z0-9+/]*={0,2}\b/g, "token"],
];

function detectSecrets(input: string): DetectedSecret[] {
  const matches: DetectedSecret[] = [];

  for (const [pattern, type] of PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(input)) !== null) {
      matches.push({
        type,
        value: match[0],
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }

  matches.sort((a, b) => a.start - b.start || b.end - a.end);

  const deduped: DetectedSecret[] = [];
  let lastEnd = -1;
  for (const m of matches) {
    if (m.start >= lastEnd) {
      deduped.push(m);
      lastEnd = m.end;
    }
  }

  return deduped;
}

// ── Crypto Helpers (AES-256-GCM via Web Crypto API) ──

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function importKey(base64Key: string): Promise<CryptoKey> {
  const keyBytes = base64ToBytes(base64Key);
  if (keyBytes.length !== 32) {
    throw new Error(
      `Vault encryption key must be 32 bytes (AES-256). Got ${keyBytes.length} bytes.`
    );
  }
  return crypto.subtle.importKey(
    "raw",
    keyBytes.buffer as ArrayBuffer,
    "AES-GCM",
    false,
    ["encrypt", "decrypt"]
  );
}

async function encrypt(
  key: CryptoKey,
  plaintext: string
): Promise<{ encrypted: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    encoded
  );
  return {
    encrypted: bytesToBase64(new Uint8Array(ciphertext)),
    iv: bytesToBase64(iv),
  };
}

async function decrypt(
  key: CryptoKey,
  encryptedB64: string,
  ivB64: string
): Promise<string> {
  const ciphertext = base64ToBytes(encryptedB64);
  const iv = base64ToBytes(ivB64);
  const plainBytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    ciphertext.buffer as ArrayBuffer
  );
  return new TextDecoder().decode(plainBytes);
}

function generateVaultId(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(21));
  let id = "vlt_";
  for (let i = 0; i < bytes.length; i++) id += chars[bytes[i] % chars.length];
  return id;
}

// ── Public API ──

/**
 * Generate a new AES-256 vault encryption key.
 * Returns a base64-encoded 32-byte key. Store this securely —
 * Engram never sees it.
 */
export async function generateVaultKey(): Promise<string> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64(key);
}

/**
 * Scan message content for secrets, encrypt each one client-side,
 * and replace with vault reference tokens. Returns modified content
 * and the encrypted vault entries to send alongside the message.
 */
export async function processContent(
  content: string,
  config: VaultConfig
): Promise<ProcessedContent> {
  const secrets = detectSecrets(content);
  if (secrets.length === 0) {
    return { content, vaultEntries: [] };
  }

  const key = await importKey(config.encryptionKey);
  const entries: VaultEntry[] = [];

  // Replace from end → start so indices stay valid
  let result = content;
  for (let i = secrets.length - 1; i >= 0; i--) {
    const secret = secrets[i];
    const vaultId = generateVaultId();
    const { encrypted, iv } = await encrypt(key, secret.value);

    entries.push({
      id: vaultId,
      encrypted_value: encrypted,
      iv,
      secret_type: secret.type,
    });

    result =
      result.slice(0, secret.start) +
      `[VAULT:${vaultId}]` +
      result.slice(secret.end);
  }

  // Entries were pushed in reverse order — fix for consistency
  entries.reverse();

  return { content: result, vaultEntries: entries };
}

/** The token processContent writes in place of a secret; group 1 is the entry id. */
const VAULT_TOKEN = /\[VAULT:(vlt_[A-Za-z0-9_-]+)\]/g;

/**
 * The longest entry id worth asking the server about. processContent
 * writes 25-character ids (`vlt_` plus 21), so a longer id in a token is
 * not one it wrote. Anyone who can write to a conversation, a teammate in
 * a shared one included, can type such a token, and sending it would only
 * make the request bigger. Its token stays as written.
 */
const MAX_VAULT_ID_LENGTH = 64;

/**
 * The distinct entry ids named by tokens in `texts`, in the order they
 * first appear. Ids longer than MAX_VAULT_ID_LENGTH are left out.
 */
export function vaultIdsIn(texts: Iterable<string>): string[] {
  const ids = new Set<string>();
  for (const text of texts) {
    if (typeof text !== "string") continue;
    for (const match of text.matchAll(VAULT_TOKEN)) {
      if (match[1].length <= MAX_VAULT_ID_LENGTH) ids.add(match[1]);
    }
  }
  return [...ids];
}

/**
 * Decrypt entries with the configured key, keyed by entry id.
 *
 * An entry that doesn't decrypt is left out, so its token stays as
 * written. That covers an entry saved under someone else's key (on a Team,
 * members' entries share conversations), tampered ciphertext and a bad iv.
 * If an id comes twice, the first entry that decrypts is used.
 *
 * A key that isn't a valid AES-256 key still rejects: that is a broken
 * configuration, not an entry this key can't open.
 */
export async function decryptVaultEntries(
  entries: ReadonlyArray<{ id: string; encrypted_value: string; iv: string }>,
  config: VaultConfig
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (entries.length === 0) return resolved;

  const key = await importKey(config.encryptionKey);
  const outcomes = await Promise.allSettled(
    entries.map((entry) => decrypt(key, entry.encrypted_value, entry.iv))
  );
  outcomes.forEach((outcome, i) => {
    const { id } = entries[i];
    if (outcome.status === "fulfilled" && !resolved.has(id)) {
      resolved.set(id, outcome.value);
    }
  });
  return resolved;
}

/** Replace every token whose id is in `resolved`; other tokens stay as written. */
export function replaceVaultTokens(
  content: string,
  resolved: ReadonlyMap<string, string>
): string {
  if (resolved.size === 0) return content;
  return content.replace(
    VAULT_TOKEN,
    (token, id: string) => resolved.get(id) ?? token
  );
}

/**
 * Decrypt vault entries returned by the server and resolve
 * vault tokens in message content back to plaintext secrets.
 *
 * A token stays as written when its entry is missing or doesn't decrypt
 * with this key (see decryptVaultEntries). An invalid key rejects.
 */
export async function resolveContent(
  content: string,
  vaultEntries: Array<{
    id: string;
    encrypted_value: string;
    iv: string;
  }>,
  config: VaultConfig
): Promise<string> {
  return replaceVaultTokens(
    content,
    await decryptVaultEntries(vaultEntries, config)
  );
}
