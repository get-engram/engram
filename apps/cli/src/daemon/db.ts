import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { createPrivateFileSync, PRIVATE_DIR_MODE, restrictSync } from "../private-files.js";
import { claudeProjectDir } from "./parser.js";
import type { ParsedMessage, PendingAttachment, PendingRow, SessionMeta } from "./types.js";

/** Queue id for messages whose conversation doesn't exist yet. */
export function pendingConversationId(sessionId: string): string {
  return `pending:${sessionId}`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS file_offsets (
  file_path TEXT PRIMARY KEY,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_map (
  session_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  project_dir TEXT,
  cwd TEXT,
  git_branch TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_call_id TEXT,
  tool_name TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_unsent
  ON pending_messages(conversation_id) WHERE sent_at IS NULL;

-- Sessions the user opted out of ("don't save this to engram"). Once a row
-- exists, the syncer drops every future message for the session. If part of
-- the session had already synced, delete_pending holds the server-side
-- conversation id until the remote delete succeeds (it must survive the
-- daemon being offline or restarted — "don't save this" is a promise).
CREATE TABLE IF NOT EXISTS excluded_sessions (
  session_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  delete_pending TEXT,
  created_at TEXT NOT NULL
);

-- Sessions whose conversation hasn't been created on the server yet
-- (engram#370). Their messages wait in pending_messages under
-- 'pending:<session_id>'. A row here is written in the same transaction as
-- those messages and removed in the same transaction that moves them onto
-- the real conversation, so neither a restart nor a failed create can
-- strand them: the flush loop retries every row here until it lands.
CREATE TABLE IF NOT EXISTS pending_sessions (
  session_id TEXT PRIMARY KEY,
  meta TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/**
 * Schema version 1 (engram#594): every queued capture, session mapping and
 * pending remote delete records WHICH API key it belongs to, so a capture
 * queued while one account was signed in is never sent with another
 * account's key.
 *
 * key_fp is the SHA-256 hex of the key, the same hash the server keeps in
 * api_keys.key_hash; the key itself is never stored here. NULL or '' means
 * "no key": a row from before version 1, or one queued while signed out.
 * The next key the daemon runs with claims those (claimLegacy).
 *
 * session_map is rebuilt with the conversation id as its key, because one
 * transcript session can now have a conversation in each account that
 * captured part of it, and an opt-out has to find every one of them.
 */
const SESSION_MAP_V1 = `
CREATE TABLE session_map_v1 (
  conversation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  key_fp TEXT NOT NULL DEFAULT '',
  project_dir TEXT,
  cwd TEXT,
  git_branch TEXT,
  created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO session_map_v1
  (conversation_id, session_id, key_fp, project_dir, cwd, git_branch, created_at)
  SELECT conversation_id, session_id, '', project_dir, cwd, git_branch, created_at
    FROM session_map ORDER BY created_at, rowid;
DROP TABLE session_map;
ALTER TABLE session_map_v1 RENAME TO session_map;
`;

const SCHEMA_V1 = `
CREATE INDEX IF NOT EXISTS idx_session_map_session
  ON session_map(session_id, key_fp);

CREATE INDEX IF NOT EXISTS idx_pending_unsent_key
  ON pending_messages(key_fp, conversation_id) WHERE sent_at IS NULL;

-- Conversations to delete on the server because their session was opted
-- out (engram#462), each under the key of the account that holds it. A
-- delete is only ever sent with that account's key; one for an account
-- that isn't signed in waits here until it is.
CREATE TABLE IF NOT EXISTS remote_deletes (
  conversation_id TEXT PRIMARY KEY,
  key_fp TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL
);
`;

/**
 * Schema version 2 (engram#598): sent rows are found by when they were
 * sent, so pruning them reads this index, never the text they hold. Only
 * sent rows are in it.
 */
const SCHEMA_V2 = `
CREATE INDEX IF NOT EXISTS idx_pending_sent
  ON pending_messages(sent_at) WHERE sent_at IS NOT NULL;
`;

/**
 * Schema version 3 (engram#593): conversations Engram answered it doesn't
 * have — deleted there, or not this account's, which the server doesn't
 * tell apart. Their queued messages stay here and aren't sent, and the
 * conversation is never created again. The daemon asks again a few times
 * over the next days (GONE_RECHECK_MS in syncer.ts), then stops asking.
 *
 * One row per conversation, whichever key its messages were queued under:
 * a conversation id is one account's, and its messages are only ever sent
 * with a key of that account.
 */
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS gone_conversations (
  conversation_id TEXT PRIMARY KEY,
  gone_at INTEGER NOT NULL,     -- ms since the epoch: the first such answer
  checked_at INTEGER NOT NULL,  -- ms since the epoch: the latest such answer
  checks INTEGER NOT NULL       -- how many such answers so far
);
`;

/**
 * Schema version 4 (engram#685): whether a row records which server it was
 * captured for. key_fp names the account (accountFingerprint): the key's
 * fingerprint alone on the default server, and with the server's tag on any
 * other. Before version 4 the key's fingerprint stood for whatever server
 * was configured, so a row from then, or one an older daemon writes after
 * a downgrade, has server_known = 0: its server isn't known. A server
 * other than the default is asked about such rows, never about those
 * recorded for the default server (ownershipCandidates in syncer.ts).
 */
const SERVER_KNOWN_TABLES = ["pending_messages", "session_map", "remote_deletes"] as const;

/**
 * Schema version 5 (engram#829): files Engram can keep on a paid plan wait
 * here beside their message until it is sent. `note` is the text that
 * stands for the file in the message; the syncer uploads the file and adds
 * its id to that note. A file goes when its message is sent, or deleted.
 */
const SCHEMA_V5 = `
CREATE TABLE IF NOT EXISTS pending_attachments (
  message_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  note TEXT NOT NULL,
  media_type TEXT NOT NULL,
  filename TEXT,
  data BLOB NOT NULL,
  PRIMARY KEY (message_id, seq)
);

CREATE TRIGGER IF NOT EXISTS pending_attachments_go_with_message
  AFTER DELETE ON pending_messages
BEGIN
  DELETE FROM pending_attachments WHERE message_id = old.id;
END;
`;

/** The schema version this code brings a daemon.db up to (user_version). */
export const SCHEMA_VERSION = 5;

/**
 * Deletes up to `limit` rows sent before a time, oldest first (engram#598).
 * The outer `sent_at IS NOT NULL` repeats the subquery's on purpose: a row
 * that hasn't been sent is never deleted here, whatever the subquery picks.
 * Exported for the query-plan test.
 */
export const PRUNE_SENT_SQL = `
DELETE FROM pending_messages
 WHERE id IN (SELECT id FROM pending_messages
               WHERE sent_at IS NOT NULL AND sent_at < ?
               ORDER BY sent_at LIMIT ?)
   AND sent_at IS NOT NULL`;

/** `at` the way SQLite's datetime('now') writes sent_at: UTC, to the second. */
export function sqliteTime(at: Date): string {
  return at.toISOString().slice(0, 19).replace("T", " ");
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some(
    (c) => c.name === column,
  );
}

function hasTable(db: Database.Database, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

/** Bring a daemon.db up to SCHEMA_VERSION in ONE transaction: a crash
 *  part-way leaves it at the version it had, exactly as it was, and the
 *  next start retries. */
function migrate(db: Database.Database): void {
  db.transaction(() => {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version >= SCHEMA_VERSION) return;
    if (version < 1) {
      if (!hasColumn(db, "pending_messages", "key_fp")) {
        db.exec("ALTER TABLE pending_messages ADD COLUMN key_fp TEXT");
      }
      if (!hasColumn(db, "session_map", "key_fp")) db.exec(SESSION_MAP_V1);
      db.exec(SCHEMA_V1);
    }
    db.exec(SCHEMA_V2);
    db.exec(SCHEMA_V3);
    db.exec(SCHEMA_V5);
    for (const table of SERVER_KNOWN_TABLES) {
      if (!hasColumn(db, table, "server_known")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN server_known INTEGER NOT NULL DEFAULT 0`);
      }
    }
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

/** How daemon.db's file is used, in pages (engram#598). */
export interface DbStorage {
  pageSize: number;
  /** Pages in the file. */
  pages: number;
  /** Pages in the file that hold nothing (zeroed: see secure_delete). */
  freePages: number;
  /** Whether free pages can be given back to the disk without a VACUUM
   *  (auto_vacuum = INCREMENTAL). */
  incremental: boolean;
}

type SessionPlace = { projectDir?: string; cwd?: string; gitBranch?: string };

export class DaemonDb {
  private db: Database.Database;
  /** False only for a read-only open of a daemon.db that an older daemon
   *  still owns (no key_fp yet). That daemon sends every queued row with
   *  its own key, so they all count as pending, none as held. */
  private keyed: boolean;
  /** False only for a read-only open of a daemon.db that an older daemon
   *  still owns (before version 3): no conversation is set aside there. */
  private goneKnown: boolean;
  /** False only for a read-only open of a daemon.db that an older daemon
   *  still owns (before version 4): no row records its server there. */
  private serversKnown: boolean;

  /**
   * `readonly` is for the CLI reading a daemon's database while the daemon
   * runs: it changes nothing (no schema, no migration, no -wal file of its
   * own making) and throws instead of creating a file that isn't there.
   */
  constructor(dbPath: string, options: { readonly?: boolean } = {}) {
    if (options.readonly) {
      this.db = new Database(dbPath, { readonly: true, fileMustExist: true });
      this.keyed = hasColumn(this.db, "pending_messages", "key_fp");
      this.goneKnown = hasTable(this.db, "gone_conversations");
      this.serversKnown = hasColumn(this.db, "pending_messages", "server_known");
      return;
    }
    // The queue holds captured transcript text, so its files are the
    // user's alone (engram#627). The database file is created 0600 before
    // SQLite opens it, and SQLite gives the -wal and -shm files it creates
    // the database file's mode. Files from before the fix are set to 0600
    // first. By path on purpose: opening and closing the database file
    // here would drop locks this process holds on it through SQLite.
    mkdirSync(dirname(dbPath), { recursive: true, mode: PRIVATE_DIR_MODE });
    createPrivateFileSync(dbPath);
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) restrictSync(file);
    this.db = new Database(dbPath);
    // What is deleted from the queue doesn't stay in the file (engram#598).
    // A new file gives the space it frees back to the disk (only possible
    // before its first table; an older file is converted by compact()).
    // secure_delete overwrites deleted text with zeros instead of leaving
    // it in free pages, and journal_size_limit = 0 cuts the write-ahead log
    // back each time it starts over, so earlier versions of pages don't
    // linger at its end either.
    if (this.db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined) {
      this.db.pragma("auto_vacuum = INCREMENTAL");
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("secure_delete = ON");
    this.db.pragma("journal_size_limit = 0");
    this.db.exec(SCHEMA);
    migrate(this.db);
    this.keyed = true;
    this.goneKnown = true;
    this.serversKnown = true;
  }

  // ── File offsets ──

  getFileOffset(filePath: string): number {
    const row = this.db
      .prepare("SELECT byte_offset FROM file_offsets WHERE file_path = ?")
      .get(filePath) as { byte_offset: number } | undefined;
    return row?.byte_offset ?? 0;
  }

  setFileOffset(filePath: string, offset: number): void {
    this.db
      .prepare(
        `INSERT INTO file_offsets (file_path, byte_offset, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(file_path)
         DO UPDATE SET byte_offset = excluded.byte_offset, updated_at = excluded.updated_at`,
      )
      .run(filePath, offset);
  }

  // ── Session map ──

  /** The session's conversation in the account `keyFp` belongs to (the
   *  newest, if more than one was ever created there). */
  getConversationId(sessionId: string, keyFp: string): string | null {
    const row = this.db
      .prepare(
        `SELECT conversation_id FROM session_map
          WHERE session_id = ? AND key_fp = ?
          ORDER BY rowid DESC LIMIT 1`,
      )
      .get(sessionId, keyFp) as { conversation_id: string } | undefined;
    return row?.conversation_id ?? null;
  }

  setSessionMap(
    sessionId: string,
    conversationId: string,
    meta: SessionPlace,
    keyFp: string,
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_map
           (conversation_id, session_id, key_fp, project_dir, cwd, git_branch, created_at, server_known)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'), 1)`,
      )
      .run(
        conversationId,
        sessionId,
        keyFp,
        meta.projectDir ?? null,
        meta.cwd ?? null,
        meta.gitBranch ?? null,
      );
  }

  /** True when the session already has a conversation under a key other
   *  than `keyFp` — one that may turn out to be the same account's. */
  mappedUnderOtherKey(sessionId: string, keyFp: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM session_map WHERE session_id = ? AND key_fp <> ? LIMIT 1")
        .get(sessionId, keyFp) !== undefined
    );
  }

  // ── Excluded sessions (engram#462) ──

  isSessionExcluded(sessionId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM excluded_sessions WHERE session_id = ?")
        .get(sessionId) !== undefined
    );
  }

  /** Record the opt-out. An existing row is kept as it is: a delete it still
   *  carries from before version 1 is claimed later (claimLegacy). */
  markSessionExcluded(sessionId: string, reason: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO excluded_sessions
           (session_id, reason, delete_pending, created_at)
         VALUES (?, ?, NULL, datetime('now'))`,
      )
      .run(sessionId, reason);
  }

  /** Conversations still to delete on the server with the key `keyFp`
   *  (the opt-out arrived after part of the session had synced), oldest
   *  first. */
  getPendingRemoteDeletes(
    keyFp: string,
  ): Array<{ conversation_id: string; session_id: string | null }> {
    return this.db
      .prepare(
        `SELECT conversation_id, session_id FROM remote_deletes
          WHERE key_fp = ? ORDER BY created_at, rowid`,
      )
      .all(keyFp) as Array<{ conversation_id: string; session_id: string | null }>;
  }

  clearPendingRemoteDelete(conversationId: string): void {
    this.db
      .prepare("DELETE FROM remote_deletes WHERE conversation_id = ?")
      .run(conversationId);
  }

  /**
   * Drop every local row for a conversation, sent or not — used when the
   * user opts a session out. Returns how many of them had never been sent
   * (engram#628): a sent row is only this machine's record of a message the
   * server already has, and counting those told the user that messages
   * were dropped before they could be sent when none were.
   */
  deleteAllForConversation(conversationId: string): number {
    return this.db.transaction(() => {
      const { c: unsent } = this.db
        .prepare("SELECT COUNT(*) AS c FROM pending_messages WHERE conversation_id = ? AND sent_at IS NULL")
        .get(conversationId) as { c: number };
      this.db.prepare("DELETE FROM pending_messages WHERE conversation_id = ?").run(conversationId);
      this.db.prepare("DELETE FROM gone_conversations WHERE conversation_id = ?").run(conversationId);
      return unsent;
    })();
  }

  /**
   * Opt a session out on this machine, in ONE transaction (engram#584):
   * mark it excluded, record a server-side delete for its conversation in
   * EVERY account that has one (each under that account's key), and drop
   * everything queued for it, whichever key it was queued under. Returns
   * those conversations and how many of the messages dropped had never been
   * sent.
   *
   * As separate steps, a failure part-way could mark the session excluded
   * and leave its queue in place, still due to be sent. Nothing would ever
   * drop it: an excluded session returns before the drop is reached.
   */
  excludeSession(
    sessionId: string,
    reason: string,
  ): { conversations: Array<{ conversationId: string; keyFp: string }>; dropped: number } {
    return this.db.transaction(() => {
      this.markSessionExcluded(sessionId, reason);
      const mapped = this.db
        .prepare(
          `SELECT conversation_id, key_fp, server_known FROM session_map
            WHERE session_id = ? ORDER BY rowid`,
        )
        .all(sessionId) as Array<{ conversation_id: string; key_fp: string; server_known: number }>;
      // A delete is for the server its conversation is on: what the mapping
      // records about that server, the delete records too (engram#685).
      const remember = this.db.prepare(
        `INSERT OR IGNORE INTO remote_deletes
           (conversation_id, key_fp, session_id, created_at, server_known)
         VALUES (?, ?, ?, datetime('now'), ?)`,
      );
      let dropped = this.dropPendingSession(sessionId);
      for (const r of mapped) {
        remember.run(r.conversation_id, r.key_fp || null, sessionId, r.server_known);
        dropped += this.deleteAllForConversation(r.conversation_id);
      }
      const conversations = mapped.map((r) => ({ conversationId: r.conversation_id, keyFp: r.key_fp }));
      return { conversations, dropped };
    })();
  }

  /** A create that was in flight when its session was opted out: delete
   *  the new conversation on the server (with the key that created it) and
   *  drop whatever is queued for the session, in ONE transaction. */
  excludeCreatedConversation(sessionId: string, conversationId: string, keyFp: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO remote_deletes
             (conversation_id, key_fp, session_id, created_at, server_known)
           VALUES (?, ?, ?, datetime('now'), 1)`,
        )
        .run(conversationId, keyFp, sessionId);
      this.dropPendingSession(sessionId);
      this.deleteAllForConversation(conversationId);
    })();
  }

  // ── Pending sessions (engram#370) ──

  /** Queue messages for a session that has no conversation yet, recording
   *  the session in the same transaction (latest metadata wins). */
  enqueuePendingSession(
    sessionId: string,
    meta: SessionMeta,
    messages: ParsedMessage[],
    keyFp: string | null,
  ): void {
    const upsert = this.db.prepare(
      `INSERT INTO pending_sessions (session_id, meta, created_at, updated_at)
       VALUES (?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(session_id)
       DO UPDATE SET meta = excluded.meta, updated_at = excluded.updated_at`,
    );
    this.db.transaction(() => {
      upsert.run(sessionId, JSON.stringify({ ...meta, sessionId }));
      this.enqueue(pendingConversationId(sessionId), messages, keyFp);
    })();
  }

  /** Sessions waiting for their conversation that have messages queued
   *  under `keyFp`, oldest first. A row whose metadata can't be read still
   *  comes back (with placeholder metadata): its messages must never be
   *  stranded by a bad meta blob. */
  getPendingSessions(keyFp: string | null): Array<{ sessionId: string; meta: SessionMeta }> {
    const rows = this.db
      .prepare(
        `SELECT session_id, meta FROM pending_sessions ps
          WHERE EXISTS (
            SELECT 1 FROM pending_messages pm
             WHERE pm.sent_at IS NULL AND pm.key_fp IS ?
               AND pm.conversation_id = 'pending:' || ps.session_id)
          ORDER BY created_at, session_id`,
      )
      .all(keyFp) as Array<{ session_id: string; meta: string }>;
    return rows.map((r) => ({
      sessionId: r.session_id,
      meta: parseStoredMeta(r.session_id, r.meta),
    }));
  }

  /**
   * Finish a pending session for one account in ONE transaction: record the
   * mapping (when `meta` is given — a fresh create), move the messages
   * queued under `keyFp` onto the real conversation, and forget the
   * pending row once nothing is left under the temporary id. Messages
   * another key queued for the same session stay where they are, for that
   * account. A crash can't leave messages under the temporary id with
   * nothing left to retry them. Returns the number of messages moved.
   */
  completePendingSession(
    sessionId: string,
    conversationId: string,
    keyFp: string,
    meta?: SessionPlace,
  ): number {
    return this.db.transaction(() => {
      if (meta) this.setSessionMap(sessionId, conversationId, meta, keyFp);
      const pendingId = pendingConversationId(sessionId);
      const moved = this.db
        .prepare(
          `UPDATE pending_messages SET conversation_id = ?
            WHERE conversation_id = ? AND sent_at IS NULL AND key_fp = ?`,
        )
        .run(conversationId, pendingId, keyFp).changes;
      const left = this.db
        .prepare(
          "SELECT 1 FROM pending_messages WHERE conversation_id = ? AND sent_at IS NULL LIMIT 1",
        )
        .get(pendingId);
      if (left === undefined) {
        this.db.prepare("DELETE FROM pending_sessions WHERE session_id = ?").run(sessionId);
      }
      return moved;
    })();
  }

  /** Drop a pending session and everything queued under its temporary id
   *  (opt-out). Returns how many of those messages had never been sent. */
  dropPendingSession(sessionId: string): number {
    return this.db.transaction(() => {
      const dropped = this.deleteAllForConversation(
        pendingConversationId(sessionId),
      );
      this.db
        .prepare("DELETE FROM pending_sessions WHERE session_id = ?")
        .run(sessionId);
      return dropped;
    })();
  }

  /**
   * Messages queued under 'pending:<id>' with no pending_sessions row —
   * left by a daemon older than engram#370, whose session record lived only
   * in memory and died with that process. Give each such session a row so
   * the flush loop creates its conversation like any other; the metadata is
   * rebuilt from the transcript path when daemon.db still tracks one.
   * Returns the adopted session ids.
   */
  adoptOrphanedPendingRows(): string[] {
    const orphans = this.db
      .prepare(
        `SELECT DISTINCT substr(conversation_id, 9) AS session_id
           FROM pending_messages
          WHERE sent_at IS NULL
            AND substr(conversation_id, 1, 8) = 'pending:'
            AND substr(conversation_id, 9) NOT IN (SELECT session_id FROM pending_sessions)`,
      )
      .all() as Array<{ session_id: string }>;
    if (orphans.length === 0) return [];

    const candidates = this.db.prepare(
      "SELECT file_path FROM file_offsets WHERE instr(file_path, ?) > 0 ORDER BY updated_at DESC",
    );
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO pending_sessions (session_id, meta, created_at, updated_at)
       VALUES (?, ?, datetime('now'), datetime('now'))`,
    );
    this.db.transaction(() => {
      for (const { session_id } of orphans) {
        const paths = session_id
          ? (candidates.all(session_id) as Array<{ file_path: string }>).map(
              (r) => r.file_path,
            )
          : [];
        const filePath = paths.find((p) => isTranscriptOf(p, session_id));
        insert.run(session_id, JSON.stringify(recoveredSessionMeta(session_id, filePath)));
      }
    })();
    return orphans.map((o) => o.session_id);
  }

  // ── Pending messages ──

  /** Queue messages for the account signed in when they were captured
   *  (`null`: none was, so no server is known either). */
  enqueue(conversationId: string, messages: ParsedMessage[], keyFp: string | null): void {
    const stmt = this.db.prepare(
      `INSERT INTO pending_messages
         (conversation_id, role, content, tool_call_id, tool_name, metadata, created_at, key_fp,
          server_known)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?)`,
    );
    const serverKnown = keyFp === null ? 0 : 1;
    const file = this.db.prepare(
      `INSERT INTO pending_attachments (message_id, seq, note, media_type, filename, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );

    const insertMany = this.db.transaction((msgs: ParsedMessage[]) => {
      for (const m of msgs) {
        const { lastInsertRowid } = stmt.run(
          conversationId,
          m.role,
          m.content,
          m.toolCallId ?? null,
          m.toolName ?? null,
          m.metadata ? JSON.stringify(m.metadata) : null,
          keyFp,
          serverKnown,
        );
        (m.attachments ?? []).forEach((a, seq) => {
          file.run(lastInsertRowid, seq, a.note, a.mediaType, a.filename ?? null, Buffer.from(a.data, "base64"));
        });
      }
    });

    insertMany(messages);
  }

  // ── Files waiting beside their message (engram#829) ──

  /** The files queued with a message, in the order they are in it. */
  attachmentsOf(messageId: number): PendingAttachment[] {
    return this.db
      .prepare(
        `SELECT seq, note, media_type, filename, data FROM pending_attachments
          WHERE message_id = ? ORDER BY seq`,
      )
      .all(messageId) as PendingAttachment[];
  }

  /** Whether any of these messages has a file queued with it. */
  hasAttachments(messageIds: number[]): boolean {
    if (messageIds.length === 0) return false;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM pending_attachments
            WHERE message_id IN (${messageIds.map(() => "?").join(",")}) LIMIT 1`,
        )
        .get(...messageIds) !== undefined
    );
  }

  /** Conversation ids with unsent messages queued under `keyFp`, but for
   *  those Engram said it doesn't have (engram#593). */
  getPendingConversationIds(keyFp: string | null): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT conversation_id FROM pending_messages
          WHERE sent_at IS NULL AND key_fp IS ?${this.notGone()}`,
      )
      .all(keyFp) as { conversation_id: string }[];
    return rows.map((r) => r.conversation_id);
  }

  // ── Conversations Engram doesn't have (engram#593) ──

  /**
   * Record that Engram answered it has no conversation `conversationId`
   * (deleted, or not this account's), at `at` (ms). Its queued messages
   * stay here and are no longer sent, until clearGone. Returns how many
   * times in a row Engram has answered so, this one included.
   */
  markGone(conversationId: string, at: number): number {
    const row = this.db
      .prepare(
        `INSERT INTO gone_conversations (conversation_id, gone_at, checked_at, checks)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(conversation_id)
         DO UPDATE SET checked_at = excluded.checked_at, checks = checks + 1
         RETURNING checks`,
      )
      .get(conversationId, at, at) as { checks: number };
    return row.checks;
  }

  /** Engram has the conversation after all: its messages are sent again. */
  clearGone(conversationId: string): void {
    this.db.prepare("DELETE FROM gone_conversations WHERE conversation_id = ?").run(conversationId);
  }

  /** The conversations Engram said it doesn't have that have unsent
   *  messages queued under `keyFp`: when it last said so, and how many
   *  times. */
  getGoneConversations(
    keyFp: string | null,
  ): Array<{ conversationId: string; checkedAt: number; checks: number }> {
    if (!this.goneKnown) return [];
    const rows = this.db
      .prepare(
        `SELECT conversation_id, checked_at, checks FROM gone_conversations g
          WHERE EXISTS (
            SELECT 1 FROM pending_messages pm
             WHERE pm.conversation_id = g.conversation_id
               AND pm.sent_at IS NULL AND pm.key_fp IS ?)
          ORDER BY gone_at, conversation_id`,
      )
      .all(keyFp) as Array<{ conversation_id: string; checked_at: number; checks: number }>;
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      checkedAt: r.checked_at,
      checks: r.checks,
    }));
  }

  /** Unsent messages of one conversation, whichever key queued them. */
  getUnsentCount(conversationId: string): number {
    return this.count("conversation_id = ?", conversationId);
  }

  /** Unsent messages of conversations Engram said it doesn't have,
   *  whichever key queued them: they're kept here, and not sent. */
  getNotSentCount(): number {
    if (!this.goneKnown) return 0;
    return this.count("conversation_id IN (SELECT conversation_id FROM gone_conversations)");
  }

  /** The condition that leaves out conversations Engram said it doesn't
   *  have; none for a daemon.db from before version 3. */
  private notGone(): string {
    return this.goneKnown
      ? " AND conversation_id NOT IN (SELECT conversation_id FROM gone_conversations)"
      : "";
  }

  /** Dequeue up to `limit` unsent messages a conversation has under `keyFp`. */
  dequeue(conversationId: string, limit: number, keyFp: string | null): PendingRow[] {
    return this.db
      .prepare(
        `SELECT * FROM pending_messages
         WHERE conversation_id = ? AND sent_at IS NULL AND key_fp IS ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(conversationId, keyFp, limit) as PendingRow[];
  }

  /** Replace queued messages' content with its scrubbed text (engram#588). */
  updateContents(rows: Array<{ id: number; content: string }>): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare("UPDATE pending_messages SET content = ? WHERE id = ?");
    this.db.transaction((rs: Array<{ id: number; content: string }>) => {
      for (const r of rs) stmt.run(r.content, r.id);
    })(rows);
  }

  markSent(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(",");
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE pending_messages SET sent_at = datetime('now')
           WHERE id IN (${placeholders})`,
        )
        .run(...ids);
      // Sent: Engram has the files, or the message went with its notes only.
      this.db.prepare(`DELETE FROM pending_attachments WHERE message_id IN (${placeholders})`).run(...ids);
    })();
  }

  // ── Pruning sent rows (engram#598) ──

  /**
   * Delete up to `limit` rows that were sent before `before`, oldest first,
   * and return how many were deleted. A row is marked sent only once the
   * server has confirmed it has the messages (markSent), and a row that
   * hasn't been sent is never deleted here, however old it is.
   */
  pruneSent(before: Date, limit: number): number {
    return this.db.prepare(PRUNE_SENT_SQL).run(sqliteTime(before), limit).changes;
  }

  storage(): DbStorage {
    const read = (pragma: string) => this.db.pragma(pragma, { simple: true }) as number;
    return {
      pageSize: read("page_size"),
      pages: read("page_count"),
      freePages: read("freelist_count"),
      incremental: read("auto_vacuum") === 2,
    };
  }

  /** Give up to `pages` free pages back to the disk (a file in incremental
   *  mode only; elsewhere this does nothing). Returns how many went. */
  releaseFreePages(pages: number): number {
    const before = this.storage().freePages;
    this.db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
    return before - this.storage().freePages;
  }

  /** Copy the write-ahead log into the file and empty it, so the log
   *  keeps no copy of pages since changed. False when a reader in another
   *  process kept it from finishing; the next one does. */
  checkpoint(): boolean {
    // Without waiting: for a reader that is behind, it would wait out the
    // whole busy timeout, and the daemon with it.
    const wait = this.db.pragma("busy_timeout", { simple: true }) as number;
    this.db.pragma("busy_timeout = 0");
    try {
      const [result] = this.db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
      return result?.busy === 0;
    } finally {
      this.db.pragma(`busy_timeout = ${wait}`);
    }
  }

  /**
   * Rewrite the file with only what it holds now, and switch it to giving
   * freed space back from then on (engram#598). For a daemon.db from
   * before that: its free pages may still hold text deleted or rewritten
   * before secure_delete was on, and its space never went back to the
   * disk. One VACUUM, which is a single transaction: if it fails part-way
   * (a full disk), the file is as it was. Every row keeps its rowid.
   */
  compact(): void {
    this.db.pragma("auto_vacuum = INCREMENTAL");
    this.db.exec("VACUUM");
  }

  /** Unsent messages queued under `keyFp`; every unsent message when no
   *  key is given. Neither counts the messages of a conversation Engram
   *  said it doesn't have (engram#593): those aren't sent. */
  getPendingCount(keyFp?: string): number {
    if (keyFp === undefined || !this.keyed) return this.count(`1 = 1${this.notGone()}`);
    return this.count(`key_fp IS ?${this.notGone()}`, keyFp);
  }

  /** Unsent messages waiting for an account other than `keyFp` (`null`:
   *  every unsent message — nobody is signed in to send them), but for
   *  those of a conversation Engram said it doesn't have. */
  getHeldCount(keyFp: string | null): number {
    if (!this.keyed) return 0;
    if (keyFp === null) return this.count(`1 = 1${this.notGone()}`);
    return this.count(`key_fp IS NOT ?${this.notGone()}`, keyFp);
  }

  private count(where: string, ...params: Array<string | null>): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM pending_messages WHERE sent_at IS NULL AND ${where}`)
        .get(...params) as { c: number }
    ).c;
  }

  // ── Which key a queued row belongs to (engram#594) ──

  /** Every other key something here is queued or mapped under. */
  otherKeyFps(keyFp: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT key_fp FROM pending_messages
            WHERE sent_at IS NULL AND key_fp IS NOT NULL AND key_fp <> '' AND key_fp <> ?
           UNION
           SELECT key_fp FROM session_map WHERE key_fp <> '' AND key_fp <> ?
           UNION
           SELECT key_fp FROM remote_deletes
            WHERE key_fp IS NOT NULL AND key_fp <> '' AND key_fp <> ?`,
        )
        .all(keyFp, keyFp, keyFp) as Array<{ key_fp: string }>
    ).map((r) => r.key_fp);
  }

  /**
   * Hand what is queued or mapped under each of `from` to `toFp`, in ONE
   * transaction — for keys the server confirmed are the same account's (a
   * rotated or re-issued key, engram#594). With `unknownServerOnly`, only
   * the rows that don't record their server move (engram#685): those
   * recorded for the default server stay its own. What moves records the
   * server it now goes to.
   */
  adoptKeys(
    from: ReadonlyArray<{ fp: string; unknownServerOnly?: boolean }>,
    toFp: string,
  ): { messages: number; sessions: number; deletes: number } {
    const statements = (only: string) => ({
      messages: this.db.prepare(
        `UPDATE pending_messages SET key_fp = ?, server_known = 1
          WHERE sent_at IS NULL AND key_fp = ?${only}`,
      ),
      sessions: this.db.prepare(
        `UPDATE session_map SET key_fp = ?, server_known = 1 WHERE key_fp = ?${only}`,
      ),
      deletes: this.db.prepare(
        `UPDATE remote_deletes SET key_fp = ?, server_known = 1 WHERE key_fp = ?${only}`,
      ),
    });
    const all = statements("");
    const unknownOnly = statements(" AND server_known = 0");
    return this.db.transaction(() => {
      const moved = { messages: 0, sessions: 0, deletes: 0 };
      for (const { fp, unknownServerOnly } of from) {
        if (!fp || fp === toFp) continue;
        const s = unknownServerOnly ? unknownOnly : all;
        moved.messages += s.messages.run(toFp, fp).changes;
        moved.sessions += s.sessions.run(toFp, fp).changes;
        moved.deletes += s.deletes.run(toFp, fp).changes;
      }
      return moved;
    })();
  }

  /**
   * The keys something here is queued, mapped or to be deleted under
   * without a record of its server (engram#685): from before version 4,
   * or from an older daemon. Rows queued while no key was in use aren't
   * among them: claimLegacy gives those to an account, server and all.
   */
  unknownServerFps(): string[] {
    return (
      this.db
        .prepare(
          `SELECT key_fp FROM pending_messages
            WHERE sent_at IS NULL AND server_known = 0 AND key_fp IS NOT NULL AND key_fp <> ''
           UNION
           SELECT key_fp FROM session_map WHERE server_known = 0 AND key_fp <> ''
           UNION
           SELECT key_fp FROM remote_deletes
            WHERE server_known = 0 AND key_fp IS NOT NULL AND key_fp <> ''`,
        )
        .all() as Array<{ key_fp: string }>
    ).map((r) => r.key_fp);
  }

  /**
   * Give the account `keyFp` everything that belongs to no key: rows from
   * before version 1 and rows queued while signed out, the session mappings
   * from before version 1, and the opt-out deletes an older daemon left in
   * excluded_sessions. What it gets is its own, its server's included
   * (engram#685). ONE transaction.
   */
  claimLegacy(keyFp: string): void {
    this.db.transaction(() => {
      // Two statements so each is an index search, not a scan of the queue.
      this.db
        .prepare(
          `UPDATE pending_messages SET key_fp = ?, server_known = 1
            WHERE sent_at IS NULL AND key_fp IS NULL`,
        )
        .run(keyFp);
      this.db
        .prepare(
          `UPDATE pending_messages SET key_fp = ?, server_known = 1
            WHERE sent_at IS NULL AND key_fp = ''`,
        )
        .run(keyFp);
      this.db
        .prepare("UPDATE session_map SET key_fp = ?, server_known = 1 WHERE key_fp = ''")
        .run(keyFp);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO remote_deletes
             (conversation_id, key_fp, session_id, created_at, server_known)
           SELECT delete_pending, ?, session_id, created_at, 1
             FROM excluded_sessions WHERE delete_pending IS NOT NULL`,
        )
        .run(keyFp);
      this.db
        .prepare("UPDATE excluded_sessions SET delete_pending = NULL WHERE delete_pending IS NOT NULL")
        .run();
      this.db
        .prepare(
          "UPDATE remote_deletes SET key_fp = ?, server_known = 1 WHERE key_fp IS NULL OR key_fp = ''",
        )
        .run(keyFp);
    })();
  }

  // ── Stats ──

  /**
   * `pendingMessages` are the unsent messages the account `keyFp` will send,
   * and `heldMessages` the ones waiting for another account. No `keyFp`:
   * every unsent message is pending. `null`: nobody is signed in, so every
   * unsent message is held. `unknownServerFp` (engram#685): the key's own
   * fingerprint, for an account on a server other than the default — what
   * the key queued without a record of its server is sent there too, once
   * that server confirms the key (see ownershipCandidates in syncer.ts).
   * `notSentMessages` are those of conversations Engram said it doesn't
   * have (engram#593), whoever is signed in: they're in neither of the
   * other two.
   */
  getStats(keyFp?: string | null, unknownServerFp?: string): {
    trackedFiles: number;
    pendingMessages: number;
    heldMessages: number;
    notSentMessages: number;
    sessionsMapped: number;
  } {
    const files = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM file_offsets")
        .get() as { c: number }
    ).c;
    const sessions = (
      this.db
        .prepare("SELECT COUNT(DISTINCT session_id) as c FROM session_map")
        .get() as { c: number }
    ).c;
    let pending: number;
    let held: number;
    if (keyFp === undefined || !this.keyed) {
      pending = this.getPendingCount();
      held = 0;
    } else if (keyFp === null) {
      pending = 0;
      held = this.getHeldCount(null);
    } else if (unknownServerFp === undefined || unknownServerFp === keyFp) {
      pending = this.getPendingCount(keyFp);
      held = this.getHeldCount(keyFp);
    } else {
      // Every row of a daemon.db from before version 4 is without a record
      // of its server. Neither IS nor server_known (NOT NULL) yields NULL,
      // so NOT takes exactly the rest.
      const mine = this.serversKnown
        ? "(key_fp IS ? OR (key_fp IS ? AND server_known = 0))"
        : "(key_fp IS ? OR key_fp IS ?)";
      pending = this.count(`${mine}${this.notGone()}`, keyFp, unknownServerFp);
      held = this.count(`NOT ${mine}${this.notGone()}`, keyFp, unknownServerFp);
    }
    return {
      trackedFiles: files,
      pendingMessages: pending,
      heldMessages: held,
      notSentMessages: this.getNotSentCount(),
      sessionsMapped: sessions,
    };
  }

  close(): void {
    this.db.close();
  }
}

/** Placeholder metadata for a session whose own was lost. */
function unknownSessionMeta(sessionId: string): SessionMeta {
  return { sessionId, projectDir: "", recovered: true };
}

function parseStoredMeta(sessionId: string, raw: string): SessionMeta {
  try {
    const meta = JSON.parse(raw) as unknown;
    if (
      meta &&
      typeof meta === "object" &&
      typeof (meta as SessionMeta).projectDir === "string"
    ) {
      return { ...(meta as SessionMeta), sessionId };
    }
  } catch {
    // fall through to the placeholder
  }
  return unknownSessionMeta(sessionId);
}

/** True when `filePath` is the transcript file named for `sessionId`:
 *  Claude Code writes `<id>.jsonl`, Codex `rollout-<time>-<id>.jsonl`. */
function isTranscriptOf(filePath: string, sessionId: string): boolean {
  const name = basename(filePath);
  return name === `${sessionId}.jsonl` || name.endsWith(`-${sessionId}.jsonl`);
}

/**
 * Best-effort metadata for an orphaned session (engram#370). The transcript
 * path tells us the host and, for Claude Code, the project; anything we
 * can't tell stays empty (the conversation is titled by host). Exported for
 * tests.
 */
export function recoveredSessionMeta(
  sessionId: string,
  filePath: string | undefined,
): SessionMeta {
  // One separator for the checks below: Windows paths use backslashes
  // (engram#602).
  const normalized = filePath?.replace(/\\/g, "/");
  if (filePath && normalized?.includes("/.claude/projects/")) {
    return {
      sessionId,
      projectDir: claudeProjectDir(filePath),
      host: "claude-code",
      recovered: true,
    };
  }
  if (normalized && /(^|\/)rollout-[^/]*\.jsonl$/.test(normalized)) {
    return { sessionId, projectDir: "", host: "codex", recovered: true };
  }
  if (normalized && /\/sessions\/[^/]+\/[^/]+\/session(\.v\d+)?\.jsonl(\.zstd)?$/.test(normalized)) {
    return { sessionId, projectDir: "", host: "deepseek-harness", recovered: true };
  }
  return unknownSessionMeta(sessionId);
}
