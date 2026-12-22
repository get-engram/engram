import { recordEmbedding } from "./capacity.js";
async function meteredEmbeddings(env:Env, organizationId:string, texts:string[]) {
  const result=await generateEmbeddings(env.AI,texts);
  await recordEmbedding(env.DB,organizationId,texts);
  return result;
}
import { HTTPException } from "hono/http-exception";
import {
  generateId,
  chunkMessages,
  chunkId,
  summarizeChunk,
  redactMessages,
  CONVERSATION_MODIFY_REFUSAL,
  type MessageInput,
  type Message,
  type Conversation,
  type ChunkResult,
} from "@getengram/shared";
import {
  insertConversation,
  getConversationById,
  getConversationByFingerprint,
  getDefaultConversationId,
  getUnindexedDefaultConversationId,
  DEFAULT_CONVERSATION_TAG,
  listConversations as dbListConversations,
  deleteConversationById,
  insertMessagesWithCount,
  getMessagesByConversation,
  getMaxSequence,
  insertChunks,
  getVectorizeIdsByConversation,
  insertVaultEntryStatements,
  getMessageById,
  deleteMessageWithCount,
  updateMessageContent,
  getMessagesBySequenceRange,
  getChunksOverlappingSequence,
  replaceChunks,
  getR2MessageIdsByConversation,

  insertMessageRevision,
  insertReindexKept,
  nextRevisionNumber,
  getR2RevisionIdsByMessage,
  getR2RevisionIdsByConversation,
} from "@getengram/db";
import { generateEmbeddings } from "./embedding.js";
import {
  releaseStorage,
  checkAndTrackIndexing,
  boundContent,
  IndexingQuotaError,
  type TierCheckResult,
} from "./tier.js";
import { storeContent, deleteContent, loadContent, loadContentOrNull } from "./content-store.js";
import { restoreMissingBody } from "./content-integrity.js";
import { audit } from "./audit.js";
import {
  copyChunkTextsToR2,
  chunkObjectKey,
  deleteChunkObjects,
  deleteConversationChunkObjects,
} from "./chunk-store.js";
import { deleteVectorsByIds } from "./vectorize.js";
import type { Env, AuthContext } from "../types.js";
import { canAccessConversation, canModifyConversation } from "./spaces.js";
import {
  deleteConversationAttachments,
  deleteMessageAttachments,
  linkAttachments,
} from "./attachments.js";
import { dbFor } from "./shards.js";
import { writesPaused } from "./writes-paused.js";
import { trackOrgWriter, withOrgWriter } from "./move-writers.js";
import { importStartsAt, recordImportCursorStatement, takeImportCursor } from "./import-cursor.js";

export async function createConversation(
  db: D1Database,
  organizationId: string,
  title?: string,
  agentId?: string,
  tags?: string[],
  metadata?: Record<string, unknown>,
  space?: { seatId?: string | null; visibility?: "shared" | "private" },
  main: D1Database = db,
): Promise<string> {
  const created = await createConversationDedup(
    db, organizationId, title, agentId, tags, metadata, space, main,
  );
  return created.id;
}

/**
 * Create a conversation, honoring importer idempotency (engram#254):
 * when metadata.import_fingerprint is present and a conversation with
 * that fingerprint already exists for the org, return it instead of
 * creating a duplicate. The fingerprint is also promoted to its indexed
 * column on insert.
 *
 * `db` is the organization's database and `main` the one holding its
 * counters (orgDatabases, engram#394); they are the same until it moves.
 */
export async function createConversationDedup(
  db: D1Database,
  organizationId: string,
  title?: string,
  agentId?: string,
  tags?: string[],
  metadata?: Record<string, unknown>,
  space?: { seatId?: string | null; visibility?: "shared" | "private" },
  main: D1Database = db,
): Promise<{ id: string; existing: boolean; message_count: number }> {
  const fingerprint =
    typeof metadata?.import_fingerprint === "string" && metadata.import_fingerprint
      ? metadata.import_fingerprint.slice(0, 200)
      : null;

  if (fingerprint) {
    const dupe = await getConversationByFingerprint(db, organizationId, fingerprint);
    if (dupe) return { id: dupe.id, existing: true, message_count: dupe.message_count ?? 0 };
  }

  const id = generateId("conv");
  await insertConversation(
    db,
    id,
    organizationId,
    title ?? null,
    agentId ?? null,
    tags ?? [],
    metadata ?? {},
    space?.seatId ?? null,
    space?.visibility ?? "shared",
    main,
  );
  if (fingerprint) {
    await db
      .prepare("UPDATE conversations SET import_fingerprint = ? WHERE id = ?")
      .bind(fingerprint, id)
      .run();
  }
  return { id, existing: false, message_count: 0 };
}

/**
 * Get the org's default memory conversation, creating it on first use. This
 * is the target for append_messages calls that don't specify a conversation —
 * it lets agents "just remember this" without managing conversation ids.
 */
export async function getOrCreateDefaultConversation(
  db: D1Database,
  organizationId: string,
  main: D1Database = db,
): Promise<string> {
  return (await findOrCreateDefaultConversation(db, organizationId, main)).id;
}

/** The default memory conversation's title. */
export const DEFAULT_CONVERSATION_TITLE = "Memory";

/**
 * getOrCreateDefaultConversation, also saying whether this call created it:
 * creating it is a conversation.created webhook event like any other
 * (engram#895).
 *
 * There is one default per organization, whoever saves: the organization's
 * Memory, started by no seat and shared, which only the owner can delete. A
 * Team member's save that names no conversation lands there too. It is
 * found through the tag index (getDefaultConversationId), a seek of a few
 * rows. Only when that finds nothing is the tags column read
 * (getUnindexedDefaultConversationId), so a Memory that lacks its index row
 * is reused rather than joined by a second one; that read walks the
 * organization's conversations, which happens once, before its first
 * default save, or while an index row is missing.
 */
export async function findOrCreateDefaultConversation(
  db: D1Database,
  organizationId: string,
  main: D1Database = db,
): Promise<{ id: string; created: boolean }> {
  const existing =
    (await getDefaultConversationId(db, organizationId)) ??
    (await getUnindexedDefaultConversationId(db, organizationId));
  if (existing?.id) return { id: existing.id, created: false };
  const id = await createConversation(
    db,
    organizationId,
    DEFAULT_CONVERSATION_TITLE,
    undefined,
    [DEFAULT_CONVERSATION_TAG],
    undefined,
    { seatId: null, visibility: "shared" },
    main,
  );
  return { id, created: true };
}

/**
 * The tags a caller asked a new conversation to carry, without the one that
 * marks the organization's default Memory. Only
 * findOrCreateDefaultConversation sets that tag: a conversation a caller
 * tagged with it could otherwise be taken for the Memory, and every default
 * save then written into a conversation its starter can delete.
 */
export function callerTags(tags: string[] | undefined): string[] | undefined {
  return tags?.filter((tag) => tag !== DEFAULT_CONVERSATION_TAG);
}

export interface VaultEntryInput {
  id: string;
  encrypted_value: string;
  iv: string;
  secret_type: string;
}

/**
 * Maintenance write freeze.
 *
 * Set WRITES_FROZEN=1 to reject writes for the length of a maintenance
 * window. Used for operations that must not race with concurrent inserts —
 * notably rebuilding the messages table to reclaim freed pages (#383), where
 * a row written mid-copy would be silently dropped by the table swap.
 *
 * Freezing rather than reconciling afterwards is a deliberate choice: it is
 * the only approach that is zero-loss *by construction* rather than by
 * getting a delta query right. The rebuild takes minutes, and the CLI daemon
 * already queues locally and retries on failure, so for the largest writers
 * this degrades to a pause rather than an error.
 *
 * Reads, search and recall stay fully available throughout.
 */
export function assertWritesEnabled(env: Env): void {
  if (env.WRITES_FROZEN === "1") {
    const message =
      "Engram is paused for a few minutes of scheduled maintenance. " +
      "Nothing already saved is affected, and nothing is lost — retry shortly, " +
      "or let your client retry automatically.";
    throw writesPaused(message);
  }
}

/**
 * Bound single-message content by TRUNCATING, not rejecting. This caps
 * worst-case stored bytes (a free org's 10k-message cap x this ceiling is the
 * storage ceiling) without wedging the CLI sync daemon, which cannot split one
 * oversized message and would otherwise re-send and re-fail the same row
 * forever. A visible marker keeps it honest — the reader sees the memory was
 * clipped rather than silently altered. Enormous single messages are
 * tool-output dumps (Claude Code), where the tail is the least useful part;
 * the request still succeeds and every other message is stored verbatim.
 *
 * Every body goes through boundContent, not only long ones: a screenshot's
 * base64 becomes a short note before anything else sees it (engram#386), so
 * the redactor never mistakes it for a secret and a short body that carries
 * a small image is noted too. Exported for direct testing.
 */
export function boundMessageContent(messageInputs: MessageInput[]): MessageInput[] {
  return messageInputs.map((m) => {
    const content = boundContent(m.content);
    return content === m.content ? m : { ...m, content };
  });
}

const CONVERSATION_NOT_FOUND = "No conversation with that id exists in this account.";

/**
 * The answer for a conversation the caller can't write to: absent, another
 * tenant's, or another seat's private one, indistinguishably. An
 * HTTPException rather than a bare Error, which reached app.onError as a 500:
 * a mistyped conversation_id got "internal_error" and landed in the logs as a
 * server fault. Both layers pass it on: app.onError as this 404, the MCP tool
 * guard as this JSON body. The message is set as well as the body, so no
 * reader of it is ever handed an empty string (engram#592).
 */
function conversationNotFound(): HTTPException {
  return new HTTPException(404, {
    message: CONVERSATION_NOT_FOUND,
    res: Response.json(
      { error: "conversation_not_found", message: CONVERSATION_NOT_FOUND },
      { status: 404 },
    ),
  });
}

/**
 * The answer for a conversation the caller can see but did not start, to a
 * delete or an edit (canModifyConversation). Thrown before anything is
 * written, so the conversation, its messages, files, vault entries and
 * index are as they were, and the caller's audit and webhook steps never
 * run. Both layers pass it on as they do conversationNotFound: app.onError
 * as this 403, the MCP tool guard as this JSON body.
 */
function conversationModifyRefused(): HTTPException {
  return new HTTPException(403, {
    message: CONVERSATION_MODIFY_REFUSAL.message,
    res: Response.json(CONVERSATION_MODIFY_REFUSAL, { status: 403 }),
  });
}

const IMPORT_MOVED =
  "This conversation has changed since the import planned what to send to it: " +
  "another import may be adding to it. Nothing from this request was saved; " +
  "run the import again to pick up where the conversation is now.";

/**
 * An import's batch that doesn't start where the conversation's import is
 * (engram#751): the same batch sent again, or one planned before another
 * import of the same file added to the conversation. Storing it would store
 * messages twice. `import_moved` is the code the CLI branches on.
 */
function importMoved(): HTTPException {
  return new HTTPException(409, {
    message: IMPORT_MOVED,
    res: Response.json({ error: "import_moved", message: IMPORT_MOVED }, { status: 409 }),
  });
}

/**
 * Store `messageInputs` (and their vault entries) in a conversation.
 *
 * Throws only BEFORE the append commits: the messages, the conversation's
 * message_count and the vault entries commit in one batch, and everything
 * after that batch is best-effort and never throws. Callers rely on it: a
 * throw means no message was stored, so they refund the append's charges
 * (engram#591), and the client's resend is not a duplicate. (A throw can
 * leave R2 bodies written for message ids that never got a row; nothing
 * references them — engram#574 sweeps that prefix.)
 *
 * `viewer` is the caller's identity for the private-space rule (engram#264):
 * another seat's private conversation is answered exactly like a missing
 * one. Every append surface passes it.
 */
export const appendMessagesWithContext = trackOrgWriter(async function appendMessagesWithContext(
  env: Env,
  organizationId: string,
  conversationId: string,
  messageInputs: MessageInput[],
  vaultEntries?: VaultEntryInput[],
  viewer?: AuthContext,
): Promise<{ messages: Message[]; conversationMetadata: unknown }> {
  const orgDb = await dbFor(env, organizationId);
  assertWritesEnabled(env);

  // An import's progress marker (engram#751) describes the conversation, not
  // a message: it comes off before anything stores or indexes the messages,
  // and is written to the conversation in the batch that stores them.
  const taken = takeImportCursor(boundMessageContent(messageInputs));
  messageInputs = taken.messages;
  const importCursor = taken.cursor;

  // The lookup is org-scoped, so another tenant's id is indistinguishable
  // from a nonexistent one — the correct answer either way.
  const conv = await getConversationById(orgDb, conversationId, organizationId);
  if (
    !conv ||
    (viewer &&
      !canAccessConversation(viewer, conv as { visibility?: string | null; seat_id?: string | null }))
  ) {
    throw conversationNotFound();
  }

  // An import's batch is stored only where the import is (engram#751), so a
  // batch sent again, or planned before another import of the same file
  // added to the conversation, can't store messages twice. Checked before
  // anything is stored; the batch checks again as it commits.
  const importFrom = importCursor ? importCursor.next - messageInputs.length : 0;
  if (importCursor && !importStartsAt(conv, importFrom)) throw importMoved();

  // The sequences these messages expect. The batch below assigns the real
  // ones as it commits, and they replace these. The two differ only when
  // another append to this conversation committed in between (engram#905).
  const seqResult = await getMaxSequence(orgDb, conversationId);
  let nextSeq = (seqResult?.max_seq ?? 0) + 1;

  // Build message records
  const messages: Message[] = messageInputs.map((input) => {
    const msg: Message = {
      id: generateId("msg"),
      conversation_id: conversationId,
      organization_id: organizationId,
      role: input.role,
      content: input.content,
      tool_call_id: input.tool_call_id ?? null,
      tool_name: input.tool_name ?? null,
      sequence: nextSeq++,
      metadata: input.metadata ?? {},
      created_at: new Date().toISOString(),
    };
    return msg;
  });

  // Redact secrets, credentials, and PII before storage
  const { messages: redacted, totalRedactions } = redactMessages(messages);
  if (totalRedactions > 0) {
    console.log(`[redact] Scrubbed ${totalRedactions} sensitive pattern(s) from ${conversationId}`);
  }

  // Store verbatim content in R2 (D1 keeps only a pointer), falling back to
  // inline D1 if R2 is unavailable so content is never lost.
  const stored = await Promise.all(
    redacted.map((m) => storeContent(env, m.id, m.content))
  );

  // Client-encrypted vault entries (zero-knowledge — the server never
  // decrypts) commit in the same batch as the messages that reference them.
  const vaultStatements =
    vaultEntries && vaultEntries.length > 0
      ? insertVaultEntryStatements(
          orgDb,
          vaultEntries.map((e) => ({
            id: e.id,
            organizationId,
            conversationId,
            messageId: null,
            secretType: e.secret_type,
            encryptedValue: e.encrypted_value,
            iv: e.iv,
            expiresAt: null,
          })),
        )
      : [];

  // Insert message rows (content lives in R2; D1 row carries the pointer),
  // bump the conversation's message_count, and store the vault entries and
  // an import's progress marker in the SAME atomic batch: the count can
  // never drift from the actual rows, no message can be kept while the
  // secrets it points at are lost, and an import's marker is recorded
  // exactly when the messages it counts are.
  let committed: Array<number | null>;
  try {
    committed = await insertMessagesWithCount(
      orgDb,
      redacted.map((m, i) => ({
        id: m.id,
        conversationId: m.conversation_id,
        organizationId: m.organization_id,
        role: m.role,
        content: stored[i].content,
        contentEncoding: stored[i].encoding,
        toolCallId: m.tool_call_id,
        toolName: m.tool_name,
        sequence: m.sequence,
        metadata: m.metadata,
      })),
      conversationId,
      importCursor
        ? [
            ...vaultStatements,
            recordImportCursorStatement(orgDb, conversationId, organizationId, importCursor, importFrom),
          ]
        : vaultStatements,
    );
  } catch (err) {
    // The batch undoes itself when another got in after the check above.
    if (importCursor) {
      const now = await getConversationById(orgDb, conversationId, organizationId).catch(() => null);
      if (now && !importStartsAt(now, importFrom)) throw importMoved();
    }
    throw err;
  }
  if (vaultStatements.length > 0) {
    console.log(
      `[vault] Stored ${vaultStatements.length} encrypted vault entry(ies) for ${conversationId}`
    );
  }

  // Committed. Nothing below may throw (see the doc comment).
  //
  // The sequences the messages got as they committed. A search chunk's id is
  // derived from its sequences, so chunking with a stale number would replace
  // another append's chunk (engram#905).
  committed.forEach((sequence, i) => {
    if (sequence === null) return;
    messages[i].sequence = sequence;
    redacted[i].sequence = sequence;
  });

  // Files these messages name (engram#829) now belong to them. Read from the
  // text as sent, so a redaction can't hide an id. An unlinked upload is
  // kept a day before the sweep, so a failure here loses nothing at once.
  try {
    await linkAttachments(env.DB, organizationId, conversationId, messages);
  } catch (err) {
    console.warn(`[attachments] linking for ${conversationId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Indexing
  // (chunking, embeddings, Vectorize) is best-effort — if it fails, the
  // messages are still stored and become searchable on the next successful
  // index run, and an AI-model or Vectorize rate limit can't fail the append.
  let chunkCount = 0;
  try {
    const chunks = chunkMessages(redacted);
    chunkCount = chunks.length;
    if (chunks.length > 0) {
      // Generate embeddings for all chunks
      const texts = chunks.map((c) => c.text);
      const embeddings = await meteredEmbeddings(env, organizationId, texts);

      // Prepare chunk records with vectorize IDs
      const chunkRecords = chunks.map((chunk, i) => {
        // Deterministic id -> re-indexing the same window is a pure upsert,
        // never a duplicate. Same value for the row id and the vector id.
        const cid = chunkId(
          conversationId,
          chunk.startSequence,
          chunk.endSequence,
          chunk.index,
        );
        return {
          id: cid,
          conversationId,
          organizationId,
          chunkText: chunk.text,
          chunkSummary: summarizeChunk(chunk.text),
          startSequence: chunk.startSequence,
          endSequence: chunk.endSequence,
          vectorizeId: cid,
          embedding: embeddings[i],
        };
      });

      // Insert chunks into D1
      await insertChunks(
        orgDb,
        chunkRecords.map((c) => ({
          id: c.id,
          conversationId: c.conversationId,
          organizationId: c.organizationId,
          chunkText: c.chunkText,
          chunkSummary: c.chunkSummary,
          startSequence: c.startSequence,
          endSequence: c.endSequence,
          vectorizeId: c.vectorizeId,
        }))
      );

      // Second copy of each chunk's text in R2 (engram#384), written only
      // after the D1 rows exist and overlapped with the Vectorize upsert.
      // Best-effort and never throws: D1 still holds the text, and the
      // chunk mover copies anything this misses.
      const copied = copyChunkTextsToR2(
        env,
        conversationId,
        chunkRecords.map((c) => ({ id: c.id, text: c.chunkText })),
      );

      // Upsert vectors to Vectorize
      const vectors = chunkRecords.map((c) => ({
        id: c.vectorizeId,
        values: c.embedding,
        metadata: {
          organization_id: organizationId,
          conversation_id: conversationId,
          start_sequence: c.startSequence,
          end_sequence: c.endSequence,
        },
      }));

      try {
        await env.VECTORIZE.upsert(vectors);
      } finally {
        await copied;
      }
    }
  } catch (err) {
    // Log but don't fail — messages are already stored above.
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[index] Failed to index ${chunkCount} chunk(s) for ${conversationId}: ${msg}`,
    );
  }

  // The MCP tool uses the conversation's capture marker for milestones.
  // Reuse the authorized row above, including when it lives on a shard.
  return { messages, conversationMetadata: conv.metadata };
});

export async function appendMessages(...args: Parameters<typeof appendMessagesWithContext>): Promise<Message[]> {
  return (await appendMessagesWithContext(...args)).messages;
}

export async function getConversation(
  env: Env,
  viewer: AuthContext,
  conversationId: string,
  messageLimit: number,
  messageOffset: number
): Promise<{ conversation: Conversation; messages: Message[]; canModify: boolean } | null> {
  const { organizationId } = viewer;
  const orgDb = await dbFor(env, organizationId);
  const conv = await getConversationById(orgDb, conversationId, organizationId);
  // Check the stored seat and visibility before projecting the public fields
  // or loading message bodies. Both MCP and REST treat a denial as absent.
  if (!conv || !canAccessConversation(viewer, conv)) return null;
  // Read from the stored seat, which the projection below leaves out.
  const canModify = canModifyConversation(viewer, conv);

  const raw = conv as Record<string, unknown>;
  const conversation: Conversation = {
    id: raw.id as string,
    organization_id: raw.organization_id as string,
    title: raw.title as string | null,
    agent_id: raw.agent_id as string | null,
    tags: JSON.parse((raw.tags as string) || "[]"),
    metadata: JSON.parse((raw.metadata as string) || "{}"),
    message_count: raw.message_count as number,
    created_at: raw.created_at as string,
    updated_at: raw.updated_at as string,
  };

  const msgsResult = await getMessagesByConversation(
    orgDb,
    conversationId,
    organizationId,
    messageLimit,
    messageOffset
  );

  // Load message content (from R2 or legacy inline) in parallel
  const rawMessages = msgsResult.results as Array<Record<string, unknown>>;
  const messages = await Promise.all(
    rawMessages.map(async (m) => ({
      ...m,
      content: await loadContent(env, {
        id: m.id as string,
        content: m.content as string,
        content_encoding: m.content_encoding as string | null,
      }),
      metadata: JSON.parse((m.metadata as string) || "{}"),
    }))
  ) as Message[];

  return { conversation, messages, canModify };
}

/**
 * Update one message's content in place (engram: update API — requested by
 * the community Obsidian plugin). The edit goes through the same redaction
 * + compression pipeline as append, then the search index is rebuilt for
 * exactly the chunk window the message participates in: overlapping chunks
 * are deleted (D1 + FTS + Vectorize) and re-chunked from the fresh message
 * contents, so recall stays consistent with what's stored. Reindexing is
 * best-effort like append — on failure the edit is saved and search
 * catches up on the next successful index.
 *
 * Returns the updated message, or null if the conversation/message doesn't
 * exist (or the viewer can't access a private conversation). Throws
 * conversationModifyRefused, before anything is planned, charged or
 * written, when the viewer can see the conversation but did not start it
 * and is not the owner.
 */
export const updateMessage = trackOrgWriter(async function updateMessage(
  env: Env,
  organizationId: string,
  conversationId: string,
  messageId: string,
  newContent: string,
  viewer?: AuthContext
): Promise<Message | null> {
  const orgDb = await dbFor(env, organizationId);
  const conv = await getConversationById(orgDb, conversationId, organizationId);
  if (!conv) return null;
  if (
    viewer &&
    !canAccessConversation(
      viewer,
      conv as { visibility?: string | null; seat_id?: string | null }
    )
  ) {
    return null;
  }
  // The creator rule. Ahead of the reindex plan, which can write a rebuilt
  // body back (engram#572), and the indexing charge.
  if (viewer && !canModifyConversation(viewer, conv)) throw conversationModifyRefused();

  const existing = (await getMessageById(orgDb, messageId, organizationId)) as
    | (Record<string, unknown> & { conversation_id: string; sequence: number })
    | null;
  if (!existing || existing.conversation_id !== conversationId) return null;

  // Same hygiene as append: bound (engram#445 — an edit used to take
  // 1,000,000 characters straight into the embedding model, ~10x append's
  // per-message ceiling), redact, then compress for storage.
  const [bounded] = boundMessageContent([
    { role: existing.role as MessageInput["role"], content: newContent },
  ]);
  const candidate: Message = {
    id: existing.id as string,
    conversation_id: conversationId,
    organization_id: organizationId,
    role: existing.role as Message["role"],
    content: bounded.content,
    tool_call_id: (existing.tool_call_id as string | null) ?? null,
    tool_name: (existing.tool_name as string | null) ?? null,
    sequence: existing.sequence,
    metadata: JSON.parse((existing.metadata as string) || "{}"),
    created_at: existing.created_at as string,
  };
  const { messages: redacted, totalRedactions } = redactMessages([candidate]);
  if (totalRedactions > 0) {
    console.log(
      `[redact] Scrubbed ${totalRedactions} sensitive pattern(s) from edit of ${messageId}`
    );
  }
  const updated = redacted[0];

  // Plan the re-index BEFORE writing anything (engram#445): an edit
  // re-embeds the chunk window it sits in, and the indexing budget is
  // checked against that exact count. A refusal leaves the message, its
  // history and the index untouched — the caller gets a 429 instead of an
  // edit that is stored but silently unsearchable.
  const plan = await planReindex(env, conversationId, organizationId, existing.sequence, {
    repair: true,
    override: { id: messageId, content: updated.content },
  });
  const indexCheck = await meterReindex(env, organizationId, viewer, plan);
  if (!indexCheck.allowed) throw new IndexingQuotaError(indexCheck);

  // Preserve the body we are about to destroy.
  //
  // storeContent writes to the SAME R2 key, so without this the previous
  // wording is gone from both stores with no way back. Engram's whole claim
  // is that it keeps what was actually said rather than a later
  // interpretation of it — an edit used to erase exactly that. See migration
  // 0041. History is kept in full: nothing here prunes.
  //
  // Done BEFORE the overwrite and allowed to throw: losing history silently
  // is the bug being fixed, so a failure must abort the edit rather than
  // proceed and destroy it.
  //
  // The plan read the stored body already, and rebuilt it from the old
  // chunks if its object was missing (engram#572); the row read above
  // predates that rebuild, so it is used only when the plan has no body. A
  // body that could not be rebuilt is archived as the placeholder, and the
  // plan keeps the old chunks that may still hold its words.
  const previousText =
    typeof plan.previous === "string"
      ? plan.previous
      : await loadContent(env, {
          id: messageId,
          content: (existing.content as string) ?? "",
          content_encoding: (existing.content_encoding as string | null) ?? null,
        });
  const revisionId = generateId("rev");
  const revisionNo = await nextRevisionNumber(orgDb, messageId);
  const archived = await storeContent(env, revisionId, previousText);
  await insertMessageRevision(orgDb, {
    id: revisionId,
    messageId,
    conversationId,
    organizationId,
    revision: revisionNo,
    content: archived.content,
    contentEncoding: archived.encoding,
  });

  // Overwrite the R2 object for this message (same key) — falls back to inline.
  const stored = await storeContent(env, messageId, updated.content);
  await updateMessageContent(
    orgDb,
    messageId,
    organizationId,
    stored.content,
    stored.encoding
  );

  // A file the new text names, uploaded since (engram#829). Best-effort.
  try {
    await linkAttachments(env.DB, organizationId, conversationId, [{ id: messageId, content: updated.content }]);
  } catch (err) {
    console.warn(`[attachments] linking for ${messageId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Rebuild the affected slice of the search index — planned above, before
  // the write, so the budget could refuse first.
  try {
    if (plan.kept) {
      await noteKept(env, organizationId, conversationId, "edit", existing, plan.kept);
    }
    await applyReindex(env, conversationId, organizationId, plan);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[index] Failed to reindex after edit of ${messageId}: ${msg}`
    );
  }

  return updated;
});

/**
 * A search-index rebuild for the chunk window that spans one sequence: the
 * chunks currently covering it (stale once a message in it changed or went
 * away) and what the window's CURRENT message rows re-chunk to. Chunk
 * boundaries are per-append-batch, so re-chunking only the spanned window
 * can't shift neighbouring chunks. Shared by message edit and delete.
 *
 * `kept` is set when the window cannot be re-chunked without losing words
 * (engram#572). `old` and `chunks` are then both empty, so applying the plan
 * changes nothing and the old chunks stay where they are.
 */
interface ReindexPlan {
  old: Array<{ id: string; vectorize_id: string }>;
  chunks: ChunkResult[];
  kept?: KeptWindow;
  /**
   * The edited message's stored body before the edit: rebuilt if its object
   * was missing, null if it could not be. Unset without an edit, or if the
   * message was not in the window.
   */
  previous?: string | null;
}

export interface KeptWindow {
  /** The chunks left in place. */
  chunks: string[];
  /** Messages whose stored body could not be read or rebuilt. */
  unreadable: string[];
}

interface PlanOptions {
  /**
   * Rebuild a missing body from the window's old chunks before planning
   * (engram#572). Sound only while the window's messages are the ones the
   * chunks were cut from: before an edit or a delete writes anything.
   */
  repair: boolean;
  /**
   * Stands in for a message whose new body is not written yet: the edit path
   * plans before it writes, so the indexing budget (engram#445) can refuse
   * first.
   */
  override?: { id: string; content: string };
  /** Leaves out the message a delete is about to remove. */
  skip?: string;
}

/**
 * Work out the plan without changing the index.
 *
 * Every body in the window is read with loadContentOrNull, never through the
 * placeholder loadContent serves for a missing object (engram#572). Chunked,
 * the placeholder would replace the window's old chunks, and those may be
 * the last place that message's words are: the content-integrity repair
 * (engram#541) rebuilds a missing body from exactly that text. So with
 * `repair` on a missing body is rebuilt from the old chunks first and written
 * back, and if any body in the window still cannot be read, the plan keeps
 * the old chunks. The edited message's own stored body counts too: it is the
 * previous wording the edit archives as a revision, and the old chunks may
 * be its last copy as well.
 */
async function planReindex(
  env: Env,
  conversationId: string,
  organizationId: string,
  sequence: number,
  opts: PlanOptions
): Promise<ReindexPlan> {
  const orgDb = await dbFor(env, organizationId);
  const overlapping = await getChunksOverlappingSequence(
    orgDb,
    conversationId,
    organizationId,
    sequence
  );
  const old = overlapping.results ?? [];
  const startSeq = old.length
    ? Math.min(...old.map((c) => c.start_sequence))
    : sequence;
  const endSeq = old.length
    ? Math.max(...old.map((c) => c.end_sequence))
    : sequence;

  const windowResult = await getMessagesBySequenceRange(
    orgDb,
    conversationId,
    organizationId,
    startSeq,
    endSeq
  );
  const all = windowResult.results as Array<Record<string, unknown>>;
  const rows = all.filter((m) => m.id !== opts.skip);
  const bodies = await Promise.all(rows.map((m) => loadContentOrNull(env, bodyRef(m))));

  if (opts.repair && old.length > 0 && bodies.includes(null)) {
    await repairWindow(
      env,
      organizationId,
      conversationId,
      rows,
      bodies,
      all.find((m) => m.id === opts.skip)
    );
  }

  const editedAt = opts.override ? rows.findIndex((m) => m.id === opts.override!.id) : -1;
  const previous = editedAt === -1 ? undefined : bodies[editedAt];
  const unreadable = rows.filter((_, i) => bodies[i] === null).map((m) => m.id as string);
  // Without old chunks there is nothing to keep, and the window is the
  // edited message alone (a delete leaves its own out), whose new body is
  // known.
  const chunkable = rows.every((m, i) => bodies[i] !== null || i === editedAt);
  if (unreadable.length > 0 && (old.length > 0 || !chunkable)) {
    return {
      old: [],
      chunks: [],
      kept: { chunks: old.map((c) => c.id), unreadable },
      previous,
    };
  }

  const windowMessages = rows.map((m, i) => ({
    ...m,
    content: i === editedAt ? opts.override!.content : (bodies[i] as string),
    metadata: JSON.parse((m.metadata as string) || "{}"),
  })) as unknown as Message[];

  return { old, chunks: chunkMessages(windowMessages), previous };
}

function bodyRef(m: Record<string, unknown>): {
  id: string;
  content: string;
  content_encoding: string | null;
} {
  return {
    id: m.id as string,
    content: m.content as string,
    content_encoding: (m.content_encoding as string | null) ?? null,
  };
}

/**
 * Rebuild a window's missing bodies from its old chunks and write them back
 * (engram#572), filling `bodies` in as they come back.
 *
 * Each rebuild strips its neighbours' bodies off a chunk's text, so one
 * written back can let another line up: one at a time, and again while that
 * helps. The message a delete is about to remove is out of the plan but
 * still in the chunks, so its body is one the others' rebuilds need. When it
 * is missing as well it is rebuilt too, last, and only while another body
 * is still missing; the delete then removes it again.
 *
 * A rebuilt body the write-back could not store (restoreMissingBody) still
 * fills the plan, so its words are in the new chunks, but it cannot help a
 * neighbour: their rebuilds read bodies from storage.
 */
async function repairWindow(
  env: Env,
  organizationId: string,
  conversationId: string,
  rows: Array<Record<string, unknown>>,
  bodies: Array<string | null>,
  skipped: Record<string, unknown> | undefined
): Promise<void> {
  const tries = rows.map((row, i) => ({
    row,
    done: () => bodies[i] !== null,
    fill: (text: string) => {
      bodies[i] = text;
    },
  }));
  if (skipped && (await loadContentOrNull(env, bodyRef(skipped))) === null) {
    let filled = false;
    tries.push({
      row: skipped,
      done: () => filled,
      fill: () => {
        filled = true;
      },
    });
  }
  const needed = () => bodies.includes(null);

  let progress = true;
  while (progress && needed()) {
    progress = false;
    for (const t of tries) {
      if (!needed()) break;
      if (t.done()) continue;
      const restored = await restoreOne(env, organizationId, conversationId, t.row);
      if (restored === null) continue;
      t.fill(restored.content);
      if (restored.written) progress = true;
    }
  }
}

async function restoreOne(
  env: Env,
  organizationId: string,
  conversationId: string,
  m: Record<string, unknown>
): Promise<{ content: string; written: boolean } | null> {
  try {
    const restored = await restoreMissingBody(env, organizationId, {
      id: m.id as string,
      conversation_id: conversationId,
      sequence: m.sequence as number,
      role: m.role as string,
      content_encoding: (m.content_encoding as string | null) ?? null,
    });
    if ("content" in restored) return restored;
    console.warn(
      `[reindex] could not rebuild the missing body of ${String(m.id)} in ${conversationId}: ${restored.reason}`
    );
  } catch (err) {
    console.error(
      `[reindex] rebuilding the missing body of ${String(m.id)} in ${conversationId} failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return null;
}

/**
 * A window's reindex was not applied because a body in it could not be read
 * or rebuilt (engram#572). Logged, recorded in the audit log, and kept in
 * reindex_kept until POST /admin/reindex-kept applies it (engram#575): the
 * audit log keeps 90 days, and each one is a window whose search is stale,
 * still finding a deleted message's text, until it is reindexed.
 *
 * Never throws: the edit or delete has already been written.
 */
async function noteKept(
  env: Env,
  organizationId: string,
  conversationId: string,
  trigger: "edit" | "delete",
  message: Record<string, unknown> & { sequence: number },
  kept: KeptWindow
): Promise<void> {
  const orgDb = await dbFor(env, organizationId);
  const messageId = message.id as string;
  console.error(
    `[reindex] kept ${kept.chunks.length} chunk(s) of ${conversationId} after the ${trigger} of ${messageId}: no readable body for ${kept.unreadable.join(", ")}, and those chunks may be the last copy of its words`
  );
  await audit(env.DB, organizationId, null, "index.reindex_kept", "conversation", conversationId, {
    trigger,
    message_id: messageId,
    unreadable: kept.unreadable,
    kept_chunks: kept.chunks,
  });
  try {
    await insertReindexKept(orgDb, {
      id: generateId("rk"),
      organizationId,
      conversationId,
      trigger,
      messageId,
      sequence: message.sequence,
      role: message.role as string,
      unreadable: kept.unreadable,
      keptChunks: kept.chunks,
    });
  } catch (err) {
    console.error(
      `[reindex] recording the kept window of ${conversationId} failed; the audit log still has it: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * Plan the window around `sequence` again, without rebuilding anything, and
 * apply it unless it is still kept (engram#575); `dryRun` only plans.
 * Unmetered: an internal catch-up of a reindex the user already paid for
 * with the edit or delete.
 */
export async function reapplyKeptWindow(
  env: Env,
  organizationId: string,
  conversationId: string,
  sequence: number,
  opts: { dryRun?: boolean } = {}
): Promise<{ state: "applied" | "ready"; chunks: number } | { state: "kept"; kept: KeptWindow }> {
  const apply = async () => {
    const plan = await planReindex(env, conversationId, organizationId, sequence, { repair: false });
    if (plan.kept) return { state: "kept" as const, kept: plan.kept };
    if (opts.dryRun) return { state: "ready" as const, chunks: plan.chunks.length };
    await applyReindex(env, conversationId, organizationId, plan);
    return { state: "applied" as const, chunks: plan.chunks.length };
  };
  return opts.dryRun ? apply() : withOrgWriter(env, organizationId, apply);
}

/**
 * Charge a plan's new chunks to the period's indexing budget (engram#445).
 * Unmetered without a viewer (internal callers). The caller decides what a
 * refusal means: the edit path refuses before writing; the delete path
 * proceeds but drops the stale chunks without regenerating.
 */
async function meterReindex(
  env: Env,
  organizationId: string,
  viewer: AuthContext | undefined,
  plan: ReindexPlan
): Promise<TierCheckResult> {
  if (!viewer || plan.chunks.length === 0) return { allowed: true };
  return checkAndTrackIndexing(env.DB, organizationId, viewer.tier, plan.chunks.length);
}

/**
 * Apply a plan: embed the new chunks, drop the stale vectors, swap the stale
 * rows for the new ones, then drop the stale R2 copies and put the new ones.
 * A plan with no chunks is a pure drop.
 *
 * The order keeps every chunk's text somewhere at every step (engram#567).
 * Once the clear has moved a row's text to R2, its object is the only copy,
 * so no object goes before the rows that point at it, and old and new rows
 * change in one transaction. Whatever fails, D1 holds either the old rows,
 * with their objects, or the new rows, with their text in the column:
 *   - the vector delete fails: nothing else has changed;
 *   - the swap fails (twice): the old rows and objects are as they were,
 *     some without their vectors, so the window is found by keyword alone
 *     until it is next reindexed;
 *   - anything after the swap fails: the new rows hold their text inline.
 *     A stale copy that could not be deleted is an orphan, which the sweep
 *     (engram#557) removes, or sits under a reused key, which the put below
 *     or the mover's verify rewrites; a new copy that did not land is
 *     rewritten by the verify.
 * It used to delete the objects first, so a failure between that and the
 * insert left cleared rows pointing at objects that were gone.
 */
async function applyReindex(
  env: Env,
  conversationId: string,
  organizationId: string,
  plan: ReindexPlan
): Promise<void> {
  const orgDb = await dbFor(env, organizationId);
  const { old, chunks } = plan;
  if (old.length === 0 && chunks.length === 0) return;
  const texts = chunks.map((c) => c.text);
  const embeddings = texts.length
    ? await meteredEmbeddings(env, organizationId, texts)
    : [];
  const chunkRecords = chunks.map((chunk, i) => {
    const cid = chunkId(
      conversationId,
      chunk.startSequence,
      chunk.endSequence,
      chunk.index,
    );
    return {
      id: cid,
      chunkText: chunk.text,
      chunkSummary: summarizeChunk(chunk.text),
      startSequence: chunk.startSequence,
      endSequence: chunk.endSequence,
      vectorizeId: cid,
      embedding: embeddings[i],
    };
  });

  // Vectors first, and a failure aborts with nothing else changed. A vector
  // must not outlive its row: a conversation delete finds the vectors to
  // remove through the rows, so one left behind would never be removed.
  if (old.length > 0) {
    await deleteVectorsByIds(env, old.map((c) => c.vectorize_id));
  }

  // Retried once, whatever the error. D1 can report a failure for a request
  // that committed (which is why withD1Retry retries only rejections that
  // never ran), but the swap is idempotent: a second run leaves the same rows.
  const swap = () =>
    replaceChunks(
      orgDb,
      conversationId,
      organizationId,
      old.map((c) => c.id),
      chunkRecords,
    );
  let swapped: { owned: boolean };
  try {
    swapped = await swap();
  } catch (err) {
    console.warn(
      `[reindex] chunk swap for ${conversationId} failed, retrying: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    swapped = await swap();
  }
  if (!swapped.owned) {
    // Deleted, or moved to another organization by a merge, since the plan
    // was made. The swap wrote nothing. The objects are keyed by
    // conversation, not organization, so they still belong to whoever has
    // the rows now; deleting them, or upserting vectors labelled with this
    // organization, would be wrong either way.
    console.warn(
      `[reindex] ${conversationId} no longer belongs to ${organizationId}; left its chunks as they are`
    );
    return;
  }

  if (old.length > 0) {
    // The stale copies, now that no row points at them. An edit is often a
    // redaction, so the old wording should not stay in the bucket: retried
    // once, then logged for the orphan sweep (engram#557). Every old key goes,
    // reused ones too: the put below writes those again, and if it fails the
    // row still holds its text, where a stale copy would be the wrong one.
    const oldKeys = old.map((c) => chunkObjectKey(conversationId, c.id));
    try {
      await deleteChunkObjects(env, oldKeys);
    } catch {
      try {
        await deleteChunkObjects(env, oldKeys);
      } catch (err) {
        console.error(
          `[reindex] ${oldKeys.length} stale chunk copies of ${conversationId} not deleted; the orphan sweep removes them: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  if (chunkRecords.length > 0) {
    const copied = copyChunkTextsToR2(
      env,
      conversationId,
      chunkRecords.map((c) => ({ id: c.id, text: c.chunkText })),
    );
    try {
      await env.VECTORIZE.upsert(
        chunkRecords.map((c) => ({
          id: c.vectorizeId,
          values: c.embedding,
          metadata: {
            organization_id: organizationId,
            conversation_id: conversationId,
            start_sequence: c.startSequence,
            end_sequence: c.endSequence,
          },
        }))
      );
    } finally {
      await copied;
    }
  }
}

/**
 * Permanently delete a single message: its R2 body, its D1 row (with an
 * atomic message_count decrement), and its slice of the search index — the
 * chunk window it participated in is regenerated from the remaining messages,
 * so recall can no longer surface the deleted content.
 *
 * Returns false if the conversation/message doesn't exist (or the viewer
 * can't access a private conversation) — indistinguishable from absent,
 * like the other delete paths. Throws conversationModifyRefused, before
 * anything is written, when the viewer can see the conversation but did not
 * start it and is not the owner.
 */
export const deleteMessage = trackOrgWriter(async function deleteMessage(
  env: Env,
  organizationId: string,
  conversationId: string,
  messageId: string,
  viewer?: AuthContext
): Promise<boolean> {
  const orgDb = await dbFor(env, organizationId);
  const conv = await getConversationById(orgDb, conversationId, organizationId);
  if (!conv) return false;
  if (
    viewer &&
    !canAccessConversation(
      viewer,
      conv as { visibility?: string | null; seat_id?: string | null }
    )
  ) {
    return false;
  }
  // The creator rule. Ahead of the reindex plan, which can write a rebuilt
  // body back (engram#572), and every delete.
  if (viewer && !canModifyConversation(viewer, conv)) throw conversationModifyRefused();

  const existing = (await getMessageById(orgDb, messageId, organizationId)) as
    | (Record<string, unknown> & { conversation_id: string; sequence: number })
    | null;
  if (!existing || existing.conversation_id !== conversationId) return false;

  // Plan the reindex before deleting anything (engram#572). A body missing
  // from this message's window is rebuilt from the window's chunks while
  // they still line up with its messages; once this row is gone they don't
  // (its part of the chunk text would be taken for the missing body), and
  // the reindex below replaces those chunks. The plan leaves this message
  // out, so it is what a plan made after the delete would be.
  let plan: ReindexPlan | null = null;
  try {
    plan = await planReindex(env, conversationId, organizationId, existing.sequence, {
      repair: true,
      skip: messageId,
    });
  } catch (err) {
    console.warn(
      `[index] planning the reindex before the delete of ${messageId} failed; planning again after it, without rebuilding: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // R2 before D1, same as conversation delete: the row is the only pointer
  // to the object — delete the row first and the body is orphaned forever.
  // deleteContent is idempotent for inline/missing objects.
  //
  // Edit history goes with it. The revision ROWS cascade from messages, but
  // D1 does not cascade R2, so a superseded body would otherwise stay in the
  // bucket after the user deleted the message it belonged to.
  //
  // The message's kept files (engram#829) go first, objects before rows; it
  // throws, so a failure leaves the message whole for the retry.
  await deleteMessageAttachments(env, organizationId, messageId);
  const revIds = await getR2RevisionIdsByMessage(orgDb, messageId);
  await deleteContent(env, [messageId, ...(revIds.results ?? []).map((r) => r.id)]);

  // From here until the row is gone the row points at nothing — exactly the
  // dangling `r2:*` pointer engram#541 diagnosed (placeholder served, no
  // error, no trace). A D1 hiccup here is rare, so retry once; if it still
  // fails, name the row so the content-integrity scan or a human can finish
  // the job, then surface the error so the caller knows to retry.
  try {
    await deleteMessageWithCount(orgDb, messageId, conversationId, organizationId);
  } catch {
    try {
      await deleteMessageWithCount(orgDb, messageId, conversationId, organizationId);
      console.warn(`[delete] row delete for ${messageId} succeeded on retry`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[delete] R2 body purged but row delete failed twice for ${messageId} in ${conversationId} — row now points at a missing object (engram#541): ${msg}`
      );
      throw err;
    }
  }

  // Reindex is best-effort like edit — but a failure here means the deleted
  // text may still be recalled from a stale chunk, so log it loudly.
  try {
    plan ??= await planReindex(env, conversationId, organizationId, existing.sequence, {
      repair: false,
    });
    // A kept plan drops nothing, even past the budget below: the deleted
    // text stays recallable until the missing body is restored, because
    // the chunks that hold it are the last copy of another message's words
    // (engram#572). Losing that message is the worse failure; this one is
    // in the audit log and can be fixed.
    if (plan.kept) {
      await noteKept(env, organizationId, conversationId, "delete", existing, plan.kept);
    }
    const indexCheck = await meterReindex(env, organizationId, viewer, plan);
    if (!indexCheck.allowed) {
      // Deletes are never refused. Past the budget the stale chunks still
      // go — the deleted text must not stay recallable — but the window is
      // not re-embedded.
      console.warn(
        `[index] Indexing budget exhausted for ${organizationId}; dropping stale chunks after delete of ${messageId} without regenerating`
      );
      plan = { old: plan.old, chunks: [] };
    }
    await applyReindex(env, conversationId, organizationId, plan);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[index] Failed to reindex after delete of ${messageId} — stale chunks may remain until the next reindex: ${msg}`
    );
  }

  // Deleting frees storage (engram#275), one message's worth.
  await releaseStorage(env.DB, organizationId, 1);

  return true;
});

/**
 * Permanently delete a conversation: its chunk copies, files, bodies,
 * vectors and rows. Returns false when it doesn't exist or `viewer` can't
 * see it. Throws conversationModifyRefused, before anything is deleted,
 * when `viewer` can see it but did not start it and is not the owner.
 * Without a viewer (retention, purges) there is no creator rule.
 */
export const deleteConversation = trackOrgWriter(async function deleteConversation(
  env: Env,
  organizationId: string,
  conversationId: string,
  viewer?: AuthContext
): Promise<boolean> {
  const orgDb = await dbFor(env, organizationId);
  const conv = await getConversationById(orgDb, conversationId, organizationId);
  if (!conv) return false;
  // Private-space enforcement (engram#264): only the owning seat can
  // delete a private conversation; report it as absent to others.
  if (viewer && !canAccessConversation(viewer, conv as { visibility?: string | null; seat_id?: string | null })) {
    return false;
  }
  // The creator rule: a Team member deletes only what their seat started.
  if (viewer && !canModifyConversation(viewer, conv)) throw conversationModifyRefused();

  // Get vectorize IDs to delete from Vectorize
  const chunksResult = await getVectorizeIdsByConversation(
    orgDb,
    conversationId,
    organizationId
  );
  const vectorizeIds = chunksResult.results.map((r) => r.vectorize_id);

  // Order matters, in both directions.
  //
  // R2 must go before D1: the message ids ARE the R2 keys, so once the rows
  // are deleted the objects can never be found again — they would sit in the
  // bucket forever, after we told the user the conversation was deleted.
  //
  // R2 must also go before Vectorize: deleteContent throws on failure so the
  // caller can abort, and aborting is only clean while nothing else has been
  // destroyed. Purging vectors first would leave a conversation that still
  // exists but has silently stopped being searchable.
  //
  // Chunk text copies (engram#384) go first of all. They live under
  // `<conversation_id>/`, so a prefix sweep finds every one without reading
  // the chunk rows, and it throws. Ahead of the bodies, a failed sweep
  // leaves the conversation whole and readable for the retry; behind them,
  // it would strand a conversation whose messages are already gone.
  await deleteConversationChunkObjects(env, conversationId);
  // Kept images and files (engram#829), objects before rows. Throws, like
  // the sweep above, while the conversation is still whole.
  await deleteConversationAttachments(env, organizationId, conversationId);
  const r2Ids = await getR2MessageIdsByConversation(
    orgDb,
    conversationId,
    organizationId
  );
  // Superseded bodies live under their own R2 keys and are not reachable from
  // the message ids, so they have to be collected explicitly.
  const revR2 = await getR2RevisionIdsByConversation(
    orgDb,
    conversationId,
    organizationId
  );
  const purged = await deleteContent(env, [
    ...r2Ids.results.map((r) => r.id),
    ...(revR2.results ?? []).map((r) => r.id),
  ]);

  // Delete from Vectorize (chunked to the 100-id limit — a large conversation
  // has >100 chunks and would otherwise throw code 40007).
  //
  // Best-effort by design (engram#542). This runs AFTER the R2 purge, so a
  // throw here used to produce the worst of both worlds: bodies gone, the
  // conversation still listed with every message a placeholder, and the
  // retry failing the same way — a half-deleted conversation the user could
  // neither read nor remove. Vectors are an index, not the record: search
  // resolves hits through the chunk rows, which the D1 delete below removes,
  // so an orphaned vector is unreachable and costs us, not the user. Retry
  // once, then log loudly and finish the delete.
  if (vectorizeIds.length > 0) {
    try {
      await deleteVectorsByIds(env, vectorizeIds);
    } catch {
      try {
        await deleteVectorsByIds(env, vectorizeIds);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[delete] Vectorize delete failed twice for conversation ${conversationId}; continuing with the D1 delete (${vectorizeIds.length} vector id(s) orphaned): ${msg}`
        );
      }
    }
  }

  // Delete from D1 (cascading: chunks, messages, conversation)
  await deleteConversationById(orgDb, conversationId, organizationId, env.DB);

  // Sweep the chunk prefix once more. An append racing this delete can put
  // a chunk copy after the first sweep; with the rows now gone nothing else
  // would ever remove it. Best-effort: the delete itself has succeeded.
  try {
    await deleteConversationChunkObjects(env, conversationId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[delete] second chunk-copy sweep failed for conversation ${conversationId}: ${msg}`
    );
  }

  if (purged > 0) {
    console.log(`[delete] purged ${purged} R2 object(s) for conversation ${conversationId}`);
  }

  // Deleting frees storage (engram#275) — memory never expires on its
  // own, but the user can always make room.
  const freed = (conv as { message_count?: number }).message_count ?? 0;
  await releaseStorage(env.DB, organizationId, freed);

  return true;
});
