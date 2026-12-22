import { McpTransport } from "./transport.js";
import { EngramError } from "./errors.js";
import {
  processContent,
  decryptVaultEntries,
  replaceVaultTokens,
  vaultIdsIn,
  generateVaultKey,
  type VaultConfig,
  type VaultEntry,
} from "./vault.js";
import { VaultManager } from "./vault-manager.js";
import type {
  EngramConfig,
  CreateConversationParams,
  CreateConversationResponse,
  StoreParams,
  StoreResponse,
  SearchParams,
  SearchResponse,
  GetConversationParams,
  GetConversationResponse,
  ListConversationsParams,
  ListConversationsResponse,
  DeleteConversationResponse,
  Conversation,
  Message,
  SearchResult,
} from "./types.js";

const DEFAULT_BASE_URL = "https://mcp.getengram.app";
const DEFAULT_TIMEOUT = 30_000;

/**
 * The most ids one resolve_vault call takes. Its `vault_ids` schema is
 * `.min(1).max(50)` (apps/mcp-server/src/mcp/tools/resolve-vault.ts), and
 * the server refuses a call with a 51st id outright.
 */
const RESOLVE_VAULT_MAX_IDS = 50;

type EncryptedEntry = { id: string; encrypted_value: string; iv: string };

function isEncryptedEntry(value: unknown): value is EncryptedEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.encrypted_value === "string" &&
    typeof entry.iv === "string"
  );
}

/**
 * The entries in one resolve_vault answer. An answer without a list of
 * {id, encrypted_value, iv} strings is a failed call, not an empty one:
 * reading it as "no entries" would return every token unresolved.
 */
function readResolvedEntries(raw: string): EncryptedEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new EngramError("Unexpected resolve_vault response: not JSON");
  }
  const entries = (data as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) {
    throw new EngramError("Unexpected resolve_vault response: no entries list");
  }
  if (!entries.every(isEncryptedEntry)) {
    throw new EngramError(
      "Unexpected resolve_vault response: an entry lacks id, encrypted_value or iv"
    );
  }
  return entries.map(({ id, encrypted_value, iv }) => ({ id, encrypted_value, iv }));
}

/**
 * Engram SDK client. Provides typed access to Engram's persistent memory API.
 *
 * @example
 * ```typescript
 * const engram = new Engram({ apiKey: process.env.ENGRAM_API_KEY! })
 *
 * const { conversationId } = await engram.createConversation({ title: "My Chat" })
 *
 * await engram.store({
 *   conversationId,
 *   messages: [
 *     { role: "user", content: "Hello" },
 *     { role: "assistant", content: "Hi there!" },
 *   ],
 * })
 *
 * const { results } = await engram.search({ query: "greeting" })
 * ```
 */
export class Engram {
  private transport: McpTransport;
  private vaultConfig: VaultConfig | null;

  /**
   * Named secrets manager. Store, retrieve, list, and delete
   * named secrets with client-side encryption.
   *
   * Requires vault to be configured. Access via `engram.vault`.
   *
   * @example
   * ```typescript
   * await engram.vault.set('DATABASE_URL', 'postgres://...')
   * const url = await engram.vault.get('DATABASE_URL')
   * const secrets = await engram.vault.list()
   * await engram.vault.delete('DATABASE_URL')
   * ```
   */
  get vault(): VaultManager {
    if (!this.vaultConfig) {
      throw new EngramError(
        "Vault is not configured. Pass vault.encryptionKey in the Engram constructor."
      );
    }
    return new VaultManager(this.transport, this.vaultConfig);
  }

  /**
   * Generate a new AES-256 vault encryption key.
   * Returns a base64-encoded 32-byte key. Store this securely —
   * Engram never sees it.
   */
  static generateVaultKey = generateVaultKey;

  constructor(config: EngramConfig) {
    if (!config.apiKey) {
      throw new EngramError("apiKey is required");
    }

    const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const timeout = config.timeout ?? DEFAULT_TIMEOUT;

    this.transport = new McpTransport(baseUrl, config.apiKey, timeout);
    this.vaultConfig = config.vault ?? null;
  }

  /**
   * Create a new conversation.
   */
  async createConversation(
    params: CreateConversationParams = {},
  ): Promise<CreateConversationResponse> {
    const args: Record<string, unknown> = {};
    if (params.title !== undefined) args.title = params.title;
    if (params.agentId !== undefined) args.agent_id = params.agentId;
    if (params.tags !== undefined) args.tags = params.tags;
    if (params.metadata !== undefined) args.metadata = params.metadata;

    const raw = await this.transport.callTool("create_conversation", args);
    const data = JSON.parse(raw);
    return {
      conversationId: data.conversation_id,
      // Present only when metadata.import_fingerprint matched a
      // previously imported conversation (engram#254).
      ...(data.existing === true
        ? {
            existing: true,
            ...(typeof data.message_count === "number"
              ? { messageCount: data.message_count }
              : {}),
          }
        : {}),
    };
  }

  /**
   * Store messages in a conversation. Messages are stored verbatim and
   * automatically chunked + embedded for semantic search.
   *
   * When vault is configured, secrets are detected and encrypted
   * client-side before transmission. The server stores only encrypted
   * blobs and vault reference tokens.
   */
  async store(params: StoreParams): Promise<StoreResponse> {
    let allVaultEntries: VaultEntry[] = [];

    const messages = await Promise.all(
      params.messages.map(async (m) => {
        let content = m.content;

        // Client-side vault: detect & encrypt secrets before sending
        if (this.vaultConfig) {
          const processed = await processContent(content, this.vaultConfig);
          content = processed.content;
          allVaultEntries.push(...processed.vaultEntries);
        }

        const msg: Record<string, unknown> = { role: m.role, content };
        if (m.toolCallId !== undefined) msg.tool_call_id = m.toolCallId;
        if (m.toolName !== undefined) msg.tool_name = m.toolName;
        if (m.metadata !== undefined) msg.metadata = m.metadata;
        return msg;
      })
    );

    const args: Record<string, unknown> = {
      conversation_id: params.conversationId,
      messages,
    };

    if (allVaultEntries.length > 0) {
      args.vault_entries = allVaultEntries.map((e) => ({
        id: e.id,
        encrypted_value: e.encrypted_value,
        iv: e.iv,
        secret_type: e.secret_type,
      }));
    }

    const raw = await this.transport.callTool("append_messages", args);
    const data = JSON.parse(raw);
    return {
      appended: data.appended,
      messageIds: data.message_ids,
    };
  }

  /**
   * Resolve vault tokens in message content back to plaintext secrets.
   * Fetches encrypted blobs from the server and decrypts client-side.
   * Requires vault to be configured.
   *
   * Each distinct id is requested once, 50 per resolve_vault call, one
   * call after another. Each call counts toward the plan's per-minute
   * request limit, so a set with thousands of distinct ids can be refused
   * partway (an EngramError with status 429); resolve such a set in parts,
   * a minute apart. A token stays as written when its entry is missing or
   * doesn't decrypt with this key, such as an entry another person on a
   * Team saved with their own key. A failed call rejects (network,
   * authentication, rate limit, server error, or an answer without an
   * entries list), so the result never holds tokens that were left only
   * because the server couldn't answer.
   */
  async resolveSecrets(messages: Message[]): Promise<Message[]> {
    if (!this.vaultConfig) {
      throw new EngramError(
        "Vault is not configured. Pass vault.encryptionKey in the Engram constructor."
      );
    }

    const ids = vaultIdsIn(messages.map((msg) => msg.content));
    if (ids.length === 0) return messages;

    // One call at a time, so the first failure stops the rest.
    const entries: EncryptedEntry[] = [];
    for (let i = 0; i < ids.length; i += RESOLVE_VAULT_MAX_IDS) {
      const raw = await this.transport.callTool("resolve_vault", {
        vault_ids: ids.slice(i, i + RESOLVE_VAULT_MAX_IDS),
      });
      entries.push(...readResolvedEntries(raw));
    }

    // Decrypt each entry once, then replace tokens in every message.
    const resolved = await decryptVaultEntries(entries, this.vaultConfig);
    return messages.map((msg) => ({
      ...msg,
      content:
        typeof msg.content === "string"
          ? replaceVaultTokens(msg.content, resolved)
          : msg.content,
    }));
  }

  /**
   * Semantic search across stored conversations.
   */
  async search(params: SearchParams): Promise<SearchResponse> {
    const args: Record<string, unknown> = { query: params.query };
    if (params.limit !== undefined) args.limit = params.limit;
    if (params.conversationId !== undefined)
      args.conversation_id = params.conversationId;
    if (params.tags !== undefined) args.tags = params.tags;
    if (params.snippetChars !== undefined)
      args.snippet_chars = params.snippetChars;

    const raw = await this.transport.callTool("search", args);
    const data = JSON.parse(raw);
    return {
      results: (data.results ?? []).map(mapSearchResult),
      total: data.total ?? 0,
    };
  }

  /**
   * Get a conversation with its messages. Supports pagination.
   */
  async getConversation(
    params: string | GetConversationParams,
  ): Promise<GetConversationResponse> {
    const p = typeof params === "string" ? { conversationId: params } : params;

    const args: Record<string, unknown> = {
      conversation_id: p.conversationId,
    };
    if (p.messageLimit !== undefined) args.message_limit = p.messageLimit;
    if (p.messageOffset !== undefined) args.message_offset = p.messageOffset;

    const raw = await this.transport.callTool("get_conversation", args);
    const data = JSON.parse(raw);
    return {
      conversation: mapConversation(data.conversation),
      messages: (data.messages ?? []).map(mapMessage),
    };
  }

  /**
   * List conversations with filtering and sorting.
   */
  async listConversations(
    params: ListConversationsParams = {},
  ): Promise<ListConversationsResponse> {
    const args: Record<string, unknown> = {};
    if (params.limit !== undefined) args.limit = params.limit;
    if (params.offset !== undefined) args.offset = params.offset;
    if (params.agentId !== undefined) args.agent_id = params.agentId;
    if (params.tags !== undefined) args.tags = params.tags;
    if (params.sort !== undefined) args.sort = params.sort;
    if (params.order !== undefined) args.order = params.order;

    const raw = await this.transport.callTool("list_conversations", args);
    const data = JSON.parse(raw);
    return {
      conversations: (data.conversations ?? []).map(mapConversation),
      total: data.total ?? 0,
    };
  }

  /**
   * Delete a conversation and all its messages, chunks, and embeddings.
   */
  async deleteConversation(
    conversationId: string,
  ): Promise<DeleteConversationResponse> {
    const raw = await this.transport.callTool("delete_conversation", {
      conversation_id: conversationId,
    });
    const data = JSON.parse(raw);
    return { deleted: data.deleted };
  }
}

// ── Response Mappers (snake_case → camelCase) ──

function mapConversation(raw: Record<string, unknown>): Conversation {
  return {
    id: raw.id as string,
    title: (raw.title as string) ?? null,
    agentId: (raw.agent_id as string) ?? null,
    tags: (raw.tags as string[]) ?? [],
    metadata: (raw.metadata as Record<string, unknown>) ?? {},
    messageCount: (raw.message_count as number) ?? 0,
    createdAt: raw.created_at as string,
    updatedAt: raw.updated_at as string,
  };
}

function mapMessage(raw: Record<string, unknown>): Message {
  return {
    id: raw.id as string,
    conversationId: raw.conversation_id as string,
    role: raw.role as Message["role"],
    content: raw.content as string,
    toolCallId: (raw.tool_call_id as string) ?? null,
    toolName: (raw.tool_name as string) ?? null,
    sequence: raw.sequence as number,
    metadata: (raw.metadata as Record<string, unknown>) ?? {},
    createdAt: raw.created_at as string,
  };
}

function mapSearchResult(raw: Record<string, unknown>): SearchResult {
  return {
    chunkId: raw.chunk_id as string,
    conversationId: raw.conversation_id as string,
    chunkText: raw.chunk_text as string,
    score: raw.score as number,
    startSequence: raw.start_sequence as number,
    endSequence: raw.end_sequence as number,
  };
}
