export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";
export const EMBEDDING_DIMENSIONS = 768;
export const VECTORIZE_INDEX_NAME = "engram-vectors";
export const CHUNK_WINDOW_SIZE = 5;
export const CHUNK_STRIDE = 3;
export const MAX_MESSAGES_PER_APPEND = 200;
// Cap for OAuth-connected apps (ChatGPT/Claude). Connectors store what the
// user asks to remember from the current exchange — not transcripts. A small
// cap is also what keeps the schema from reading as "send the full
// conversation history" to app-store reviewers (OpenAI, Sept 2026).
export const MAX_MESSAGES_PER_APPEND_CONNECTOR = 25;
export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_MESSAGE_LIMIT = 100;
export const DEFAULT_CONVERSATION_LIMIT = 20;

// Hard byte-ish caps enforced at every write boundary. The storage quota
// counts MESSAGES, not bytes, so without these a single caller could push
// unbounded content into the shared D1 while still reading as "sub-cap" — the
// path by which one free org reached ~17x its message cap in stored volume.
// Chars, not bytes, because it's what Zod can enforce cheaply; ~100k chars is
// a generous ceiling for a single conversation turn (far above any real chat
// message) while bounding worst-case row size.
export const MAX_MESSAGE_CONTENT_CHARS = 100_000;
// Serialized metadata is stored verbatim too; bound it so it can't be used to
// smuggle unbounded content past the content cap.
export const MAX_MESSAGE_METADATA_CHARS = 16_000;
// Longest accepted search query. An unbounded query is a cost/latency/DoS
// surface against the shared FTS index.
export const MAX_SEARCH_QUERY_CHARS = 4_096;

/**
 * The answer a Team member gets for deleting a conversation someone else
 * started, or editing or deleting its messages or files: HTTP 403 with this
 * body on REST, and this body as the text of an MCP tool error. The seat
 * that started a conversation and the account owner may change it; another
 * person's private conversation is answered as not found instead.
 *
 * Neither the code nor the sentence may contain anything an installed CLI
 * daemon reads as a rejected key, a plan limit or a rate limit. CLI 0.7 and
 * later read errors with classifyError (apps/cli/src/daemon/status.ts):
 * forbidden, unauthorized, authentication failed, invalid api key, billing,
 * rate limit, too many requests, storage_full, a code ending in
 * limit_exceeded or quota_exceeded, or a 401, 402, 403, 413 or 429 outside
 * the JSON. CLI 0.6 and earlier match substrings of the whole text: 401,
 * 402, 403, 429, a 5xx number, Authentication, billing, limit_exceeded,
 * storage_full, and "rate" anywhere, even inside a word like "generate". A
 * daemon whose opt-out delete is refused would otherwise read this as a
 * rejected key and pause all capture. The CLI's tests pin this exact JSON.
 */
export const CONVERSATION_MODIFY_REFUSAL = Object.freeze({
  error: "not_conversation_creator",
  message:
    "You can't change or delete a conversation someone else started. Ask the person who started it or the account owner.",
} as const);

// Tier definitions
// "student" is Pro entitlements at a student price — a billing distinction,
// not a capability one. Keeping it a real tier (rather than a coupon on pro)
// means the discount is revocable when enrollment lapses, and student counts
// are a plain tier query.
export type Tier = "free" | "pro" | "student" | "team" | "enterprise";

/**
 * Every tier that pays. THE place this set is spelled out on the worker side.
 *
 * Student was added to pricing and the database without anyone grepping for
 * hand-rolled `tier IN ('pro','team')` sets, and the web admin dropped paying
 * students in four places (engram-web#264). A tier added to `Tier` but not
 * here fails to compile; the guard test in paid-tiers.test.ts fails on any
 * new SQL literal or `=== "pro" || === "team"` chain.
 *
 * Mirrors PAID_TIERS in engram-web/src/lib/auth/permissions.ts — the repos
 * are not a workspace, so the constant lives once per repo, as Tier does.
 */
export const PAID_TIERS = ["pro", "student", "team", "enterprise"] as const satisfies readonly Exclude<Tier, "free">[];
export type PaidTier = (typeof PAID_TIERS)[number];
const _everyPaidTierListed: Record<Exclude<Tier, "free">, true> = {
  pro: true, student: true, team: true, enterprise: true,
} satisfies Record<PaidTier, true>;
void _everyPaidTierListed;

export function isPaidTier(t: string | null | undefined): t is PaidTier {
  return (PAID_TIERS as readonly string[]).includes(t ?? "");
}

/** Tiers promised PRIORITY support. Pro and Student get email support, not priority. */
export const PRIORITY_SUPPORT_TIERS = ["team", "enterprise"] as const satisfies readonly PaidTier[];

/**
 * Plans a customer can ASK for at checkout. Student is applied, never
 * requested (resolvePlanPrice), and Enterprise is contact-priced — so this is
 * deliberately not PAID_TIERS.
 */
export const PURCHASABLE_PLANS = ["pro", "team"] as const satisfies readonly PaidTier[];

/**
 * Render a tier tuple as a SQL IN-list. Only ever fed our own constants above,
 * never user input, so string interpolation is safe here and keeps the one
 * source of truth reaching into the queries.
 */
export function sqlTierList(tiers: readonly string[]): string {
  return tiers.map((t) => `'${t}'`).join(",");
}

const GB = 1024 ** 3;

/** The largest single image or file a paid plan keeps (engram#829). */
export const ATTACHMENT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** What can be kept: checked against the file's first bytes, never its name. */
export const ATTACHMENT_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
] as const;
export type AttachmentMediaType = (typeof ATTACHMENT_MEDIA_TYPES)[number];

export const TIER_LIMITS: Record<Tier, {
  /**
   * Lifetime message storage (engram#275) — the primary billing gate,
   * Gmail-style: memory fills up, nothing ever expires or is deleted.
   * Deleting conversations frees space; upgrading raises the ceiling.
   * For team, this is PER SEAT (pooled: seat_limit × storage_messages).
   * -1 = unlimited.
   */
  storage_messages: number;
  /**
   * Monthly write velocity. No longer the marketed gate — kept on paid
   * tiers purely as an abuse guard; free relies on the storage cap.
   * -1 = unlimited.
   */
  messages_per_month: number;
  /**
   * Monthly indexing budget in chunks embedded (engram#445/#450/#451): the
   * unit that actually costs money (Workers AI + Vectorize), counted on
   * append and on edit/delete re-index. Monotonic per period — deletes free
   * storage but never refund indexing. Sized as an abuse guard, well above
   * any legitimate month: a free org filling its whole 10k-message cap in
   * one month embeds ~10k–30k chunks. -1 = unlimited.
   */
  chunks_indexed_per_month: number;
  /**
   * Monthly search budget (engram#451): each search embeds the query and
   * runs a vector + FTS query. Abuse guard only; ~8x a heavy agent user on
   * free. -1 = unlimited.
   */
  searches_per_month: number;
  conversations: number;
  /**
   * Images and files kept byte for byte (engram#829), in bytes. 0 = the plan
   * keeps only the note. For team, PER SEAT like storage_messages. -1 =
   * unlimited. Each file is also held to ATTACHMENT_MAX_FILE_BYTES.
   */
  attachment_bytes: number;
  seats: number;
  api_keys: number;
  webhooks: boolean;
  usage_dashboard: boolean;
}> = {
  free: {
    storage_messages: 10_000,
    messages_per_month: -1, // replaced by the storage cap — full speed until full
    chunks_indexed_per_month: 100_000, // abuse guard only (3–10x a full 10k cap)
    searches_per_month: 50_000, // abuse guard only
    conversations: -1,
    attachment_bytes: 0,
    seats: 1,
    api_keys: -1, // unlimited — usage caps are the billing gate, not key count
    webhooks: false,
    usage_dashboard: false,
  },
  pro: {
    storage_messages: 1_000_000,
    messages_per_month: 100_000, // abuse guard only
    chunks_indexed_per_month: 2_000_000, // abuse guard only
    searches_per_month: 500_000, // abuse guard only
    conversations: -1,
    attachment_bytes: 5 * GB,
    seats: 1,
    api_keys: -1,
    // Every paid plan has both (engram#766). What Team adds is seats and
    // shared, pooled memory, not these.
    webhooks: true,
    usage_dashboard: true,
  },
  // Identical to pro by design — see the Tier comment above.
  student: {
    storage_messages: 1_000_000,
    messages_per_month: 100_000, // abuse guard only
    chunks_indexed_per_month: 2_000_000, // abuse guard only
    searches_per_month: 500_000, // abuse guard only
    conversations: -1,
    attachment_bytes: 5 * GB,
    seats: 1,
    api_keys: -1,
    webhooks: true,
    usage_dashboard: true,
  },
  team: {
    storage_messages: 1_000_000, // per seat, pooled across the org
    messages_per_month: 500_000, // abuse guard only
    chunks_indexed_per_month: 10_000_000, // abuse guard only
    searches_per_month: 2_000_000, // abuse guard only
    conversations: -1,
    attachment_bytes: 10 * GB, // per seat, pooled across the org
    seats: -1, // dynamic — enforced via org.seat_limit from Stripe quantity
    api_keys: -1,
    webhooks: true,
    usage_dashboard: true,
  },
  enterprise: {
    storage_messages: 3_000_000, // pooled per contracted seat
    messages_per_month: -1, // unlimited
    chunks_indexed_per_month: -1, // unlimited
    searches_per_month: -1, // unlimited
    conversations: -1,
    attachment_bytes: 25 * GB,
    seats: -1,
    api_keys: -1,
    webhooks: true,
    usage_dashboard: true,
  },
};
