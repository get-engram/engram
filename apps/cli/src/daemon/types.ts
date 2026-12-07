/** Message parsed from a Claude Code JSONL transcript line. */
export interface ParsedMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  toolCallId?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
  /**
   * Files in the message that Engram can keep on a paid plan (engram#829):
   * each one's note, exactly as it is in `content`, and its bytes. The
   * syncer uploads them and adds each one's id to its note before the
   * message is sent; without them the note is sent as it is.
   */
  attachments?: ParsedAttachment[];
}

/** A file kept beside a message until it is uploaded (engram#829). */
export interface ParsedAttachment {
  /** The note that stands for it in the message's content. */
  note: string;
  mediaType: string;
  filename?: string;
  /** The file, base64. */
  data: string;
}

/** Metadata extracted from a captured session (any host). */
export interface SessionMeta {
  sessionId: string;
  cwd?: string;
  gitBranch?: string;
  projectDir: string;
  version?: string;
  /** Host that produced the session (engram#261): "claude-code", "codex",
   *  "deepseek-harness" (engram#800). */
  host?: string;
  /**
   * Set when the daemon rebuilt this metadata from local state because the
   * session's own was lost — messages queued by a daemon older than
   * engram#370 (see DaemonDb.adoptOrphanedPendingRows).
   */
  recovered?: boolean;
}

/**
 * Emits fully-parsed messages for a session as they complete. Returns once
 * they are queued; throws a QueueWriteError when they couldn't be
 * (engram#584), and the parser lets it propagate to the watcher.
 */
export type OnMessages = (
  sessionId: string,
  meta: SessionMeta,
  messages: ParsedMessage[],
) => void;

/**
 * A per-line transcript parser for one host format (engram#261). The
 * watcher feeds it complete lines from a host's session files; it emits
 * messages via the OnMessages callback it was constructed with.
 *
 * One parser serves every file of its host, and the files are read
 * interleaved, so any state a parser keeps between lines is kept per file
 * (engram#579).
 */
export interface LineParser {
  /**
   * Feed one complete line. `offset` is the byte position where the line
   * starts in its file: a parser that buffers the line's content reports it
   * from bufferedFrom() until the content is emitted.
   */
  processLine(line: string, filePath: string, offset: number): void;
  /**
   * Byte offset of the first line of `filePath` whose content is buffered
   * and not yet emitted, or null when nothing of that file is buffered. The
   * watcher never saves a resume offset past it, so a crash re-reads the
   * line instead of losing what it held.
   */
  bufferedFrom(filePath: string): number | null;
  /** Emit buffered partial messages (e.g. a multi-block assistant turn):
   *  one file's, or every file's when no path is given. */
  flush(filePath?: string): void;
  /**
   * Drop what `filePath` has buffered, without emitting it. The watcher
   * calls this when the file's messages couldn't be queued (engram#584):
   * it reads the file again from before the buffered lines, so they are
   * parsed again then.
   */
  discard(filePath: string): void;
  /**
   * How much of a file to replay through restoreLine() when a new process
   * starts reading it part-way: bytes from the start of the file, and bytes
   * just before the resume point.
   */
  readonly resumeContext: { headBytes: number; tailBytes: number };
  /**
   * Rebuild per-file state from a line an earlier process already handled
   * (e.g. which session a file belongs to). Never emits. `offset` is where
   * the line starts in its file.
   */
  restoreLine(line: string, filePath: string, offset?: number): void;
}

/**
 * A capturable host (engram#261). Each adapter knows where its host
 * writes session transcripts and how to parse them. New hosts plug in
 * by adding an adapter — the watcher/syncer are host-agnostic.
 */
export interface HostAdapter {
  /** Stable id, used as the conversation agent_id + tag. */
  id: string;
  /** Human label for status output. */
  label: string;
  /** Directory watched recursively for *.jsonl session files. */
  watchDir: string;
  /** True when this host is actually installed (watchDir exists). */
  available(): boolean;
  /** Build a parser bound to this sync callback. */
  createParser(onMessages: OnMessages): LineParser;
  /**
   * Which files under watchDir are transcripts. Default: `*.jsonl`. A
   * `*.jsonl.zstd` transcript is read as concatenated zstd frames.
   */
  isTranscript?(filePath: string): boolean;
  /**
   * Older files whose events `filePath` repeats (engram#800: a dsh format
   * migration writes the whole log again as a new generation). Before the
   * watcher reads such a file from the start, it replays through
   * restoreLine() what this daemon already read of these.
   */
  supersedes?(filePath: string): string[];
}

/** Row from the pending_messages table. */
export interface PendingRow {
  id: number;
  conversation_id: string;
  role: string;
  content: string;
  tool_call_id: string | null;
  tool_name: string | null;
  metadata: string | null;
  created_at: string;
}

/** A file queued beside its message (engram#829). */
export interface PendingAttachment {
  seq: number;
  note: string;
  media_type: string;
  filename: string | null;
  data: Buffer;
}

/** Stats returned by `engram status`. */
export interface DaemonStats {
  running: boolean;
  pid: number | null;
  trackedFiles: number;
  pendingMessages: number;
  /** Queued under another account's key (engram#594). */
  heldMessages: number;
  /** Queued for a conversation Engram no longer has (engram#593). */
  notSentMessages: number;
  sessionsMapped: number;
}
