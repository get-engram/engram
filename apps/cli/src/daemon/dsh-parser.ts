import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { readZstdFrames } from "./zstd-frames.js";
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
// Every event is self-contained, so nothing is buffered across reads. The
// text kept matches dsh's own search extraction (session-query): text
// blocks of direct user messages and of assistant messages; reasoning,
// tool calls and results stay out, as they do for the other hosts.
//
// Two things dsh does shape the rest (checked against its source,
// session-persistence-jsonl):
//
// - A fork (`isSeeded: true`) starts with a copy of its parent's events,
//   which end at the last `session/end-seed` event tagged `inherited: true`.
//   dsh publishes a fork's header and that whole prefix in one atomic write,
//   so the cut is found by reading the file once, when its header is seen.
// - A format upgrade writes the whole log again as a new generation
//   (session.v4.jsonl after session.v3.jsonl), and may reword or drop events
//   doing it. Events carry no sequence number on disk, so a new
//   generation's messages are matched by content against what the one
//   before it already delivered.

interface DshEvent {
  type?: string;
  // Header fields.
  id?: string;
  cwd?: string;
  /** A fork: its log opens with its parent's events. */
  isSeeded?: unknown;
  data?: {
    inherited?: unknown;
    source?: { kind?: string };
    content?: unknown;
    message?: { content?: unknown };
  };
}

/** Where a fork's inherited prefix ends: its last event's unit and line. */
interface Cut {
  offset: number;
  line: number;
}

/** What one session log has said about its own session so far. */
interface LogState {
  sessionId: string | null;
  cwd: string | undefined;
  generation: number;
  /** Null when the log isn't a fork's (or its cut couldn't be found). */
  cut: Cut | null;
  /** How often each message (by content) has been read from this log. */
  seen: Map<string, number>;
  /**
   * How many of each message, by content, this log has repeated from the
   * generation before it, which delivered them already.
   */
  repeated: Map<string, number>;
}

export class DshParser implements LineParser {
  /**
   * The whole read part of a log: the messages read from it are what a
   * later generation is matched against.
   */
  readonly resumeContext = { headBytes: Number.MAX_SAFE_INTEGER, tailBytes: 0 };

  private onMessages: OnMessages;
  private files = new Map<string, LogState>();

  constructor(onMessages: OnMessages) {
    this.onMessages = onMessages;
  }

  /**
   * `unit` is one line of a plain log, or every line of one frame of a zstd
   * log. Its messages go out in one batch, queued together or not at all,
   * so a unit read again after a failed queue write repeats none of them.
   */
  processLine(unit: string, filePath: string, offset: number): void {
    const state = this.stateOf(filePath);
    let prior: LogState | null | undefined;
    const seen = new Map(state.seen);
    const repeated = new Map(state.repeated);
    const messages: ParsedMessage[] = [];

    unit.split("\n").forEach((line, i) => {
      const event = parse(line);
      if (!event || this.track(event, state, filePath)) return;
      if (inherited(state.cut, offset, i)) return;
      const message = toMessage(event);
      if (!message) return;

      const key = keyOf(message);
      bump(seen, key);
      // After the header: it says which session the log is.
      if (prior === undefined) prior = this.priorGeneration(state);
      if (prior && (repeated.get(key) ?? 0) < (prior.seen.get(key) ?? 0)) {
        bump(repeated, key);
        return;
      }
      messages.push(message);
    });

    const sessionId = state.sessionId ?? sessionIdFromPath(filePath);
    if (messages.length > 0) {
      const meta: SessionMeta = {
        sessionId,
        cwd: state.cwd,
        projectDir: state.cwd ?? "",
        host: "deepseek-harness",
      };
      this.onMessages(sessionId, meta, messages);
    }
    // Only once they're queued: a unit read again counts them again.
    state.seen = seen;
    state.repeated = repeated;
  }

  /** A unit an earlier read handled: its messages were delivered then. */
  restoreLine(unit: string, filePath: string, offset = 0): void {
    const state = this.stateOf(filePath);
    unit.split("\n").forEach((line, i) => {
      const event = parse(line);
      if (!event || this.track(event, state, filePath)) return;
      if (inherited(state.cut, offset, i)) return;
      const message = toMessage(event);
      if (message) bump(state.seen, keyOf(message));
    });
  }

  bufferedFrom(_filePath: string): number | null {
    return null; // No buffering — each line emits immediately.
  }

  flush(_filePath?: string): void {
    // No buffering.
  }

  discard(_filePath: string): void {
    // Nothing buffered. A failed unit's counts were never kept.
  }

  private stateOf(filePath: string): LogState {
    let state = this.files.get(filePath);
    if (!state) {
      state = {
        sessionId: null,
        cwd: undefined,
        generation: dshGeneration(filePath) ?? 0,
        cut: null,
        seen: new Map(),
        repeated: new Map(),
      };
      this.files.set(filePath, state);
    }
    return state;
  }

  /** The highest older generation of the same session this daemon read. */
  private priorGeneration(state: LogState): LogState | null {
    const sessionId = state.sessionId;
    if (!sessionId) return null;
    let best: LogState | null = null;
    for (const other of this.files.values()) {
      if (other === state || other.sessionId !== sessionId) continue;
      if (other.generation >= state.generation) continue;
      if (!best || other.generation > best.generation) best = other;
    }
    return best;
  }

  /** Applies the header line; true when it was one. */
  private track(event: DshEvent, state: LogState, filePath: string): boolean {
    if (event.type !== "session") return false;
    if (typeof event.id === "string" && event.id) state.sessionId = event.id;
    if (typeof event.cwd === "string" && event.cwd.trim())
      state.cwd = event.cwd;
    state.cut = event.isSeeded === true ? findCut(filePath) : null;
    return true;
  }
}

function inherited(cut: Cut | null, offset: number, line: number): boolean {
  return (
    cut !== null && (offset < cut.offset || (offset === cut.offset && line <= cut.line))
  );
}

/**
 * The last `session/end-seed {inherited: true}` event in a fork's log,
 * where dsh's own reader puts the end of the inherited prefix. A parent's
 * marker copied in before it doesn't count.
 */
function findCut(filePath: string): Cut | null {
  let cut: Cut | null = null;
  try {
    for (const unit of readAll(filePath)) {
      unit.text.split("\n").forEach((line, i) => {
        const event = parse(line);
        if (event?.type === "session/end-seed" && event.data?.inherited === true) {
          cut = { offset: unit.offset, line: i };
        }
      });
    }
  } catch {
    // Unreadable: nothing is taken for inherited.
  }
  return cut;
}

/** Every unit of a log, as the watcher reads them. */
function readAll(filePath: string): { text: string; offset: number }[] {
  if (filePath.endsWith(".zstd")) {
    const fd = openSync(filePath, "r");
    try {
      return readZstdFrames(fd, 0, fstatSync(fd).size).lines;
    } finally {
      closeSync(fd);
    }
  }
  const text = readFileSync(filePath, "utf-8");
  const units: { text: string; offset: number }[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    units.push({ text: line, offset });
    offset += Buffer.byteLength(line, "utf-8") + 1;
  }
  return units;
}

/** The message an event carries, or null when it carries none worth keeping. */
function toMessage(event: DshEvent): ParsedMessage | null {
  let role: "user" | "assistant";
  let content: unknown;
  if (event.type === "user/message") {
    // Only what the person typed: instructions, reminders, a parent
    // agent's prompt and other injected user-role content have a
    // different source.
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

function keyOf(message: ParsedMessage): string {
  return createHash("sha256")
    .update(message.role)
    .update("\0")
    .update(message.content)
    .digest("base64");
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** …/<session-id>/session.jsonl.zstd → <session-id>, for a log whose header
 *  couldn't be read. */
function sessionIdFromPath(filePath: string): string {
  return basename(dirname(filePath));
}

/** session.jsonl[.zstd] → 0, session.v4.jsonl[.zstd] → 4 (dsh's own
 *  naming, session-format's filename.ts); null when the file isn't a dsh
 *  session log. */
export function dshGeneration(filePath: string): number | null {
  const m = basename(filePath).match(
    /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/,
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
