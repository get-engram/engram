import { basename, dirname } from "node:path";
import type {
  LineParser,
  OnMessages,
  SessionMeta,
  ParsedMessage,
} from "./types.js";

// DeepSeek Harness (dsh) session logs (engram#800). One JSON event per line,
// opened by a `{"type":"session",…}` header:
//
//   $DSH_HOME/sessions/--<cwd>--/<session-id>/session[.vN].jsonl[.zstd]
//
// Every event is self-contained, so nothing is buffered across lines. The
// text kept matches dsh's own search extraction (session-query): text
// blocks of direct user messages and of assistant messages; reasoning,
// tool calls and results stay out, as they do for the other hosts.

interface DshEvent {
  type?: string;
  /** Position in the session's event log. */
  seq?: unknown;
  // Header fields.
  id?: string;
  cwd?: string;
  /** A fork's first `seedLength` events are its parent's, copied in. */
  seedLength?: unknown;
  data?: {
    source?: { kind?: string };
    content?: unknown;
    message?: { content?: unknown };
  };
}

/** What a session log has said about its own session so far. */
interface LogState {
  sessionId: string | null;
  cwd: string | undefined;
  /** Events numbered below this are the parent session's (a fork). */
  ownFrom: number | null;
}

export class DshParser implements LineParser {
  /** The header is the log's first line. */
  readonly resumeContext = { headBytes: 64 * 1024, tailBytes: 0 };

  private onMessages: OnMessages;
  private files = new Map<string, LogState>();
  /**
   * Highest `seq` delivered per session. A format migration writes the whole
   * log again as a new generation file, and a frame read again after a hold
   * repeats the events of it already queued; neither must queue a message
   * twice. In memory: across a restart, the watcher replays what a
   * superseded generation already delivered (HostAdapter.supersedes).
   */
  private delivered = new Map<string, number>();

  constructor(onMessages: OnMessages) {
    this.onMessages = onMessages;
  }

  processLine(line: string, filePath: string, _offset: number): void {
    const event = parse(line);
    if (!event) return;
    const state = this.stateOf(filePath);
    if (this.track(event, state)) return;

    const seq = seqOf(event);
    if (seq !== null && state.ownFrom !== null && seq < state.ownFrom) return;

    const message = toMessage(event);
    if (!message) return;

    const sessionId = state.sessionId ?? sessionIdFromPath(filePath);
    if (seq !== null) {
      const seen = this.delivered.get(sessionId);
      if (seen !== undefined && seq <= seen) return;
    }

    const meta: SessionMeta = {
      sessionId,
      cwd: state.cwd,
      projectDir: state.cwd ?? "",
      host: "deepseek-harness",
    };
    this.onMessages(sessionId, meta, [message]);
    if (seq !== null) this.delivered.set(sessionId, seq);
  }

  restoreLine(line: string, filePath: string): void {
    const event = parse(line);
    if (!event) return;
    const state = this.stateOf(filePath);
    if (this.track(event, state)) return;
    // A line an earlier read already handled: its message, if any, was
    // delivered then.
    const seq = seqOf(event);
    if (seq === null || !toMessage(event)) return;
    const sessionId = state.sessionId ?? sessionIdFromPath(filePath);
    if (seq > (this.delivered.get(sessionId) ?? -1))
      this.delivered.set(sessionId, seq);
  }

  bufferedFrom(_filePath: string): number | null {
    return null; // No buffering — each line emits immediately.
  }

  flush(_filePath?: string): void {
    // No buffering.
  }

  discard(_filePath: string): void {
    // Nothing buffered. The header state and delivered seqs are true of the
    // lines read again.
  }

  private stateOf(filePath: string): LogState {
    let state = this.files.get(filePath);
    if (!state) {
      state = { sessionId: null, cwd: undefined, ownFrom: null };
      this.files.set(filePath, state);
    }
    return state;
  }

  /** Applies the header line; true when it was one. */
  private track(event: DshEvent, state: LogState): boolean {
    if (event.type !== "session") return false;
    if (typeof event.id === "string" && event.id) state.sessionId = event.id;
    if (typeof event.cwd === "string" && event.cwd.trim())
      state.cwd = event.cwd;
    const seed = event.seedLength;
    state.ownFrom =
      typeof seed === "number" && Number.isSafeInteger(seed) && seed > 0
        ? seed
        : null;
    return true;
  }
}

/** The message an event carries, or null when it carries none worth keeping. */
function toMessage(event: DshEvent): ParsedMessage | null {
  let role: "user" | "assistant";
  let content: unknown;
  if (event.type === "user/message") {
    // Only what the person typed: instructions, reminders and other
    // injected user-role content have a different source.
    if (event.data?.source?.kind !== "user") return null;
    role = "user";
    content = event.data.content;
  } else if (event.type === "assistant/message") {
    role = "assistant";
    content = event.data?.message?.content;
  } else {
    return null;
  }
  const text = textOf(content);
  return text ? { role, content: text } : null;
}

/** Text blocks only, joined; a bare string is taken as it is. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) => {
      const b = block as { type?: unknown; text?: unknown } | null;
      return b && b.type === "text" && typeof b.text === "string"
        ? b.text.trim()
        : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function seqOf(event: DshEvent): number | null {
  return typeof event.seq === "number" && Number.isSafeInteger(event.seq)
    ? event.seq
    : null;
}

/** …/<session-id>/session.jsonl.zstd → <session-id>, for a log whose header
 *  couldn't be read. */
function sessionIdFromPath(filePath: string): string {
  return basename(dirname(filePath));
}

/** session.jsonl[.zstd] → 0, session.v4.jsonl[.zstd] → 4; null when the
 *  file isn't a dsh session log. */
export function dshGeneration(filePath: string): number | null {
  const m = basename(filePath).match(
    /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/,
  );
  return m ? (m[1] ? Number(m[1]) : 0) : null;
}

function parse(line: string): DshEvent | null {
  try {
    const data: unknown = JSON.parse(line);
    return data && typeof data === "object" ? (data as DshEvent) : null;
  } catch {
    return null;
  }
}
