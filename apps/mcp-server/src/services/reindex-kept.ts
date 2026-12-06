/**
 * Apply reindexes that were held back to keep a missing body's words
 * (engram#575).
 *
 * An edit or delete re-chunks its window. When a body in the window could
 * be neither read nor rebuilt, the reindex was held back and the old chunks
 * kept (engram#572), and reindex_kept recorded it. Until it is applied the
 * window's search is stale: the edit's new wording is not found, and a
 * deleted message's text still is.
 *
 * For each open record of a conversation:
 *
 *  1. Plan the window again. If every body in it can be read now (restored
 *     by the content-integrity repair, say), reindex it and resolve the
 *     record.
 *  2. Otherwise line the kept chunk text up against the messages it was cut
 *     from, as they were then: the readable bodies, each in its current
 *     wording or any earlier one from its edit history; the missing body,
 *     unknown; and a deleted message's part, unknown, wherever a sequence has
 *     no row. If exactly one body for each missing message fits every kept
 *     window, write it back (create-only, as the content-integrity repair
 *     does) and do step 1 again.
 *  3. Anything else is reported with the reason and left for a decision:
 *     nothing is written, the chunks stay.
 *
 * Report-only unless `apply` is set. The deleted message's words are never
 * restored: its part is matched only so that it is not taken for a
 * neighbour's body, and the reindex that follows drops it from search.
 */

import {
  getMessagesBySequenceRange,
  listMessageRevisions,
  listOpenReindexKept,
  resolveReindexKept,
  type ReindexKeptRow,
} from "@getengram/db";
import { loadContentOrNull } from "./content-store.js";
import { loadChunkWindows, writeBackBody, type ChunkWindow } from "./content-integrity.js";
import { reapplyKeptWindow } from "./conversation.js";
import type { Env } from "../types.js";
import { dbFor } from "./shards.js";

/** Records read per call; whole conversations only. */
const RECORDS_PER_CALL = 200;
/** Parses kept per window before it counts as ambiguous. */
const MAX_SOLUTIONS = 32;
/** What loadContent serves for a missing object, archived as an edit's previous body when nothing better was left. */
const PLACEHOLDER_PREFIX = "[Message content unavailable";

export interface KeptRecordRef {
  id: string;
  trigger: "edit" | "delete";
  message_id: string;
  sequence: number;
  created_at: string;
}

export interface KeptConversationReport {
  conversation_id: string;
  records: KeptRecordRef[];
  /**
   * reindexed: every body is readable and the windows were reindexed.
   * ready: the same, report-only; nothing was changed.
   * restorable: the missing bodies line up with exactly one reading;
   *   report-only, nothing was changed.
   * restored: they were written back and the windows reindexed.
   * needs_decision: left as it is; `reason` says why.
   */
  outcome: "reindexed" | "ready" | "restorable" | "restored" | "needs_decision";
  restored?: Array<{ message_id: string; chars: number; source_chunk: string }>;
  reason?: string;
}

export interface KeptRunResult {
  conversations: KeptConversationReport[];
  /** Pass as `after` to continue; null when nothing is left. */
  next_after: string | null;
}

export async function runReindexKept(
  env: Env,
  opts: { organizationId: string; conversationId?: string; after?: string; apply: boolean },
): Promise<KeptRunResult> {
  const orgDb = await dbFor(env, opts.organizationId);
  const res = await listOpenReindexKept(orgDb, opts.organizationId, {
    conversationId: opts.conversationId,
    after: opts.after,
    limit: RECORDS_PER_CALL + 1,
  });
  let rows = res.results ?? [];
  let next_after: string | null = null;
  if (rows.length > RECORDS_PER_CALL) {
    // Stop before the conversation the page cut through, unless it is the
    // only one: then it is taken as far as the page goes, and the next call
    // starts on it again.
    const last = rows[RECORDS_PER_CALL].conversation_id;
    const whole = rows.slice(0, RECORDS_PER_CALL).filter((r) => r.conversation_id !== last);
    rows = whole.length > 0 ? whole : rows.slice(0, RECORDS_PER_CALL);
    next_after = whole.length > 0 ? whole[whole.length - 1].conversation_id : (opts.after ?? "");
  }

  const byConv = new Map<string, ReindexKeptRow[]>();
  for (const r of rows) {
    const list = byConv.get(r.conversation_id);
    if (list) list.push(r);
    else byConv.set(r.conversation_id, [r]);
  }

  const conversations: KeptConversationReport[] = [];
  for (const [conversationId, records] of byConv) {
    try {
      conversations.push(await runConversation(env, opts.organizationId, conversationId, records, opts.apply));
    } catch (err) {
      conversations.push({
        conversation_id: conversationId,
        records: records.map(ref),
        outcome: "needs_decision",
        reason: `failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return { conversations, next_after };
}

function ref(r: ReindexKeptRow): KeptRecordRef {
  return {
    id: r.id,
    trigger: r.trigger,
    message_id: r.message_id,
    sequence: r.sequence,
    created_at: r.created_at,
  };
}

async function runConversation(
  env: Env,
  organizationId: string,
  conversationId: string,
  records: ReindexKeptRow[],
  apply: boolean,
): Promise<KeptConversationReport> {
  const report: KeptConversationReport = {
    conversation_id: conversationId,
    records: records.map(ref),
    outcome: "needs_decision",
  };

  // Step 1: what can be reindexed as things stand.
  const first = await reapplyAll(env, organizationId, conversationId, records, apply);
  if (first.open.length === 0) {
    report.outcome = apply ? "reindexed" : "ready";
    return report;
  }

  // Step 2: line the kept text up against the messages.
  const aligned = await alignConversation(env, organizationId, conversationId, records, first.unreadable);
  if ("reason" in aligned) {
    report.reason = aligned.reason;
    return report;
  }
  report.restored = aligned.bodies.map((b) => ({
    message_id: b.row.id,
    chars: b.text.length,
    source_chunk: b.sourceChunk,
  }));
  if (!apply) {
    report.outcome = "restorable";
    return report;
  }

  for (const b of aligned.bodies) {
    const back = await writeBackBody(env, organizationId, b.row, b.text, b.sourceChunk, "kept");
    if (!back.written) {
      report.reason = `writing the body of ${b.row.id} back failed: ${back.reason}`;
      return report;
    }
  }

  const second = await reapplyAll(env, organizationId, conversationId, first.open, true);
  if (second.open.length > 0) {
    report.reason = `still held back after the restore: no readable body for ${second.unreadable.join(", ")}`;
    return report;
  }
  report.outcome = "restored";
  return report;
}

/**
 * Plan each record's window again and, with `apply`, reindex every one that
 * can be and resolve its record. Returns the records still held back and the
 * messages they are held back for.
 */
async function reapplyAll(
  env: Env,
  organizationId: string,
  conversationId: string,
  records: ReindexKeptRow[],
  apply: boolean,
): Promise<{ open: ReindexKeptRow[]; unreadable: string[] }> {
  const orgDb = await dbFor(env, organizationId);
  const open: ReindexKeptRow[] = [];
  const unreadable = new Set<string>();
  for (const r of records) {
    const out = await reapplyKeptWindow(env, organizationId, conversationId, r.sequence, { dryRun: !apply });
    if (out.state === "kept") {
      open.push(r);
      for (const id of out.kept.unreadable) unreadable.add(id);
      continue;
    }
    if (out.state === "applied") {
      await resolveReindexKept(orgDb, r.id, organizationId, "reindexed");
    }
  }
  return { open, unreadable: [...unreadable] };
}

// ── Lining the kept text up ────────────────────────────────────────────────

interface MessageRow {
  id: string;
  sequence: number;
  role: string;
  content: string;
  content_encoding: string | null;
}

/** One message's place in a chunk, as it may have been when the chunk was cut. */
type Alt =
  /** A known wording, as its whole `[role]: body` part. */
  | { kind: "text"; part: string }
  | { kind: "missing"; id: string; role: string }
  | { kind: "unknown"; role: string | null };

interface Slot {
  /** A sequence with no row: its part may or may not be in the text. */
  optional: boolean;
  alts: Alt[];
}

type Solution = Map<string, string>;

interface RestoredBody {
  row: { id: string; conversation_id: string; sequence: number; role: string; content_encoding: string | null };
  text: string;
  sourceChunk: string;
}

async function alignConversation(
  env: Env,
  organizationId: string,
  conversationId: string,
  records: ReindexKeptRow[],
  unreadable: string[],
): Promise<{ bodies: RestoredBody[] } | { reason: string }> {
  const orgDb = await dbFor(env, organizationId);
  // Every kept window around the records and their missing messages.
  const windows = new Map<string, ChunkWindow>();
  const failures: string[] = [];
  const sequences = new Set(records.map((r) => r.sequence));
  const loadAround = async (seq: number) => {
    const got = await loadChunkWindows(env, organizationId, conversationId, seq);
    for (const w of got.windows) windows.set(w.id, w);
    failures.push(...got.failures);
  };
  for (const seq of sequences) await loadAround(seq);
  if (windows.size === 0) {
    return { reason: failures.length ? failures.join("; ") : "no chunk covers the held-back windows" };
  }
  if (failures.length > 0) return { reason: failures.join("; ") };

  const rowsIn = async (): Promise<MessageRow[]> => {
    const lo = Math.min(...[...windows.values()].map((w) => w.start));
    const hi = Math.max(...[...windows.values()].map((w) => w.end));
    const res = await getMessagesBySequenceRange(orgDb, conversationId, organizationId, lo, hi);
    return (res.results as unknown as MessageRow[]).filter((m) => m.sequence >= lo && m.sequence <= hi);
  };
  // A missing message's other windows hold its words too, and must agree.
  const missing = new Set(unreadable);
  for (const m of await rowsIn()) if (missing.has(m.id)) await loadAround(m.sequence);
  if (failures.length > 0) return { reason: failures.join("; ") };
  const rows = await rowsIn();
  for (const id of missing) {
    if (!rows.some((m) => m.id === id)) return { reason: `the missing message ${id} is not in the kept windows` };
  }
  const bySeq = new Map(rows.map((m) => [m.sequence, m]));
  const deletedRole = new Map<number, string>();
  for (const r of records) if (r.trigger === "delete") deletedRole.set(r.sequence, r.role);

  // What each message may have read as when its chunks were cut.
  const altsOf = new Map<string, Alt[]>();
  for (const m of rows) {
    const alts: Alt[] = [];
    const seen = new Set<string>();
    const addText = (t: string) => {
      if (!seen.has(t)) {
        seen.add(t);
        alts.push({ kind: "text", part: `[${m.role}]: ${t}` });
      }
    };
    let unknownEarlier = false;
    const body = await loadContentOrNull(env, m);
    if (body === null) {
      if (!missing.has(m.id)) return { reason: `${m.id} has no readable body and was not named by a record` };
      alts.push({ kind: "missing", id: m.id, role: m.role });
    } else {
      addText(body);
    }
    for (const rev of (await listMessageRevisions(orgDb, m.id, organizationId)).results ?? []) {
      const text = await loadContentOrNull(env, rev);
      if (text === null || text.startsWith(PLACEHOLDER_PREFIX)) unknownEarlier = true;
      else addText(text);
    }
    // An earlier wording that is lost: the chunk may hold it, and it is not
    // this message's current body, so it is matched and not restored.
    if (unknownEarlier) alts.push({ kind: "unknown", role: m.role });
    altsOf.set(m.id, alts);
  }

  // Each window on its own, then the readings every window agrees on.
  let joint: Solution[] = [new Map()];
  const sourceOf = new Map<string, string>();
  for (const w of [...windows.values()].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))) {
    const slots: Slot[] = [];
    for (let seq = w.start; seq <= w.end; seq++) {
      const m = bySeq.get(seq);
      if (m) slots.push({ optional: false, alts: altsOf.get(m.id)! });
      else slots.push({ optional: true, alts: [{ kind: "unknown", role: deletedRole.get(seq) ?? null }] });
    }
    const parsed = parseWindow(w.text, slots);
    if (parsed === "overflow") return { reason: `${w.id}: too many ways to read the chunk text` };
    if (parsed.length === 0) {
      return { reason: `${w.id}: the chunk text does not line up with the messages it was cut from` };
    }
    for (const s of parsed) for (const id of s.keys()) if (!sourceOf.has(id)) sourceOf.set(id, w.id);

    const next: Solution[] = [];
    for (const a of joint) {
      for (const b of parsed) {
        let ok = true;
        for (const [k, v] of b) if (a.has(k) && a.get(k) !== v) ok = false;
        if (!ok) continue;
        next.push(new Map([...a, ...b]));
      }
    }
    joint = dedupe(next);
    if (joint.length === 0) return { reason: "the kept windows disagree about a missing body" };
    if (joint.length > MAX_SOLUTIONS) return { reason: "too many ways to read the kept windows" };
  }

  const bodies: RestoredBody[] = [];
  for (const id of missing) {
    const values = new Set(joint.map((s) => s.get(id)));
    if (values.has(undefined)) {
      return { reason: `${id}: no kept chunk holds its current body` };
    }
    if (values.size !== 1) {
      return { reason: `${id}: the kept text can be split ${values.size} ways around it` };
    }
    const row = rows.find((m) => m.id === id)!;
    bodies.push({
      row: {
        id,
        conversation_id: conversationId,
        sequence: row.sequence,
        role: row.role,
        content_encoding: row.content_encoding,
      },
      text: [...values][0]!,
      sourceChunk: sourceOf.get(id)!,
    });
  }
  return { bodies };
}

function dedupe(solutions: Solution[]): Solution[] {
  const seen = new Map<string, Solution>();
  for (const s of solutions) {
    const key = JSON.stringify([...s].sort(([a], [b]) => a.localeCompare(b)));
    if (!seen.has(key)) seen.set(key, s);
  }
  return [...seen.values()];
}

const ANY_MARKER = /\[[^\]\n]*\]: /y;

/**
 * Every way `text` reads as the slots' parts joined by "\n", each part
 * `[role]: body`, as the chunker writes them. A known body must match
 * exactly; an unknown one runs to the end of the text or to a "\n[" that
 * starts the next part. Returns the distinct values the missing bodies take,
 * or "overflow" past MAX_SOLUTIONS.
 */
export function parseWindow(text: string, slots: Slot[]): Solution[] | "overflow" {
  const memo = new Map<string, Solution[] | "overflow">();

  const go = (i: number, pos: number, first: boolean): Solution[] | "overflow" => {
    const key = `${i}:${pos}:${first ? 1 : 0}`;
    const hit = memo.get(key);
    if (hit) return hit;
    const out: Solution[] = [];
    const add = (more: Solution[] | "overflow", extra?: [string, string]): boolean => {
      if (more === "overflow") return false;
      for (const s of more) {
        if (extra) {
          const m = new Map(s);
          m.set(extra[0], extra[1]);
          out.push(m);
        } else {
          out.push(s);
        }
      }
      return out.length <= MAX_SOLUTIONS * 4;
    };
    const done = (): Solution[] | "overflow" => {
      const r = dedupe(out);
      const v = r.length > MAX_SOLUTIONS ? "overflow" : r;
      memo.set(key, v);
      return v;
    };
    const fail = (): "overflow" => {
      memo.set(key, "overflow");
      return "overflow";
    };

    if (i === slots.length) {
      if (pos === text.length) out.push(new Map());
      return done();
    }
    const slot = slots[i];
    if (slot.optional && !add(go(i + 1, pos, first))) return fail();

    let at = pos;
    if (!first) {
      if (text[pos] !== "\n") return done();
      at = pos + 1;
    }
    for (const alt of slot.alts) {
      if (alt.kind === "text") {
        if (text.startsWith(alt.part, at) && !add(go(i + 1, at + alt.part.length, false))) return fail();
        continue;
      }
      let bodyStart: number;
      if (alt.role !== null) {
        const marker = `[${alt.role}]: `;
        if (!text.startsWith(marker, at)) continue;
        bodyStart = at + marker.length;
      } else {
        ANY_MARKER.lastIndex = at;
        const m = ANY_MARKER.exec(text);
        if (!m) continue;
        bodyStart = at + m[0].length;
      }
      for (let end = bodyStart; end <= text.length; end++) {
        if (end !== text.length && !text.startsWith("\n[", end)) continue;
        const more = go(i + 1, end, false);
        const ok =
          alt.kind === "missing" ? add(more, [alt.id, text.slice(bodyStart, end)]) : add(more);
        if (!ok) return fail();
      }
    }
    return done();
  };

  return go(0, 0, true);
}
