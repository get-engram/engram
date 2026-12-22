import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EngramError, type Engram } from "@getengram/sdk";

// status.ts writes the REAL ~/.engram/status.json (the watchdog reads it);
// exclusions.ts reads the real ~/.engram/config.json. Keep both off the
// developer's machine. The classifiers stay real.
vi.mock("../daemon/status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/status.js")>()),
  recordSuccess: vi.fn(),
  recordFailure: vi.fn(),
  recordCaptureStall: vi.fn(),
  recordCaptureResumed: vi.fn(),
  recordSignedOut: vi.fn(),
  recordSignedIn: vi.fn(),
  updatePending: vi.fn(),
  recordNextRetry: vi.fn(),
  recordDeletesRefused: vi.fn(),
}));
vi.mock("../daemon/exclusions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/exclusions.js")>()),
  isPathExcluded: () => false,
}));

import { DaemonDb } from "../daemon/db.js";
import { FIXED_KEY_FP, Syncer } from "../daemon/syncer.js";
import { recordDeletesRefused, recordFailure, recordSuccess } from "../daemon/status.js";
import type { ParsedMessage, SessionMeta } from "../daemon/types.js";

// A Team member may change only the conversations their seat started; the
// server refuses anything else with not_conversation_creator. A session's
// opt-out deletes its synced conversation, so the refusal can reach the
// daemon: say, a conversation an earlier key of the account started. Then the
// delete is kept and tried again later, and everything else goes on. It
// must never read as a rejected key, which stops all syncing for up to an
// hour; daemons since 0.7 read "forbidden" anywhere in the text as one.

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The server's refusal, exactly (CONVERSATION_MODIFY_REFUSAL). */
const NOT_CREATOR = readFileSync(resolve(__dirname, "fixtures/not-conversation-creator.json"), "utf-8").trim();

/** What the SDK throws (packages/sdk/src/transport.ts) for a tool's
 *  refusal: the tool's JSON body as the message, no code, no status. */
const refusal = (text: string) => new EngramError(text);

type Op = "create" | "store" | "delete";
type StoreParams = { conversationId: string; messages: Array<{ content: string }> };

class FakeServer {
  requests: Array<{ op: Op }> = [];
  /** What each conversation holds. */
  stored = new Map<string, string[]>();
  /** Conversations deleted through the daemon. */
  deleted: string[] = [];
  /** Thrown by every delete while set: the server's answer. */
  deleteError: (() => Error) | null = null;
  private seq = 0;

  client(): Engram {
    return {
      createConversation: async () => {
        this.requests.push({ op: "create" });
        const id = `conv_${++this.seq}`;
        this.stored.set(id, []);
        return { conversationId: id };
      },
      store: async (p: StoreParams) => {
        this.requests.push({ op: "store" });
        this.stored.get(p.conversationId)?.push(...p.messages.map((m) => m.content));
        return { stored: p.messages.length };
      },
      deleteConversation: async (id: string) => {
        this.requests.push({ op: "delete" });
        if (this.deleteError) throw this.deleteError();
        this.deleted.push(id);
        this.stored.delete(id);
      },
    } as unknown as Engram;
  }

  deletes(): number {
    return this.requests.filter((r) => r.op === "delete").length;
  }

  holds(content: string): boolean {
    return [...this.stored.values()].some((m) => m.includes(content));
  }
}

let dir: string;
let db: DaemonDb;
let server: FakeServer;
let syncer: Syncer;

const meta = (sessionId: string): SessionMeta => ({
  sessionId,
  projectDir: "myproj",
  cwd: "/work/myproj",
  host: "claude-code",
});

const msgs = (...contents: string[]): ParsedMessage[] =>
  contents.map((content, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content }));

async function flushAfter(ms: number): Promise<void> {
  vi.setSystemTime(Date.now() + ms);
  await syncer.flush();
}

async function synced(...sessions: string[]): Promise<void> {
  for (const s of sessions) await syncer.onMessages(s, meta(s), msgs(`${s}-m1`));
  await syncer.flush();
  for (const s of sessions) if (!server.holds(`${s}-m1`)) throw new Error(`${s} didn't sync`);
}

const optOut = (s: string) => syncer.onMessages(s, meta(s), msgs("engram: ignore"));

const errorLog = () => vi.mocked(console.error).mock.calls.map((c) => c.join(" "));
const authHolds = () => errorLog().filter((l) => l.includes("API key rejected"));
const failureKinds = () => vi.mocked(recordFailure).mock.calls.map((c) => c[1]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engram-delete-not-creator-"));
  db = new DaemonDb(join(dir, "daemon.db"));
  server = new FakeServer();
  syncer = new Syncer(db, server.client());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const f of [recordSuccess, recordFailure, recordDeletesRefused]) vi.mocked(f).mockClear();
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("an opt-out delete refused as someone else's conversation", () => {
  it("keeps saving, never holds as a rejected key, and keeps the delete to try again", async () => {
    await synced("s1");
    server.deleteError = () => refusal(NOT_CREATOR);
    await optOut("s1");
    expect(server.deletes()).toBe(1);

    // Other sessions keep saving, at once and after.
    await syncer.onMessages("s2", meta("s2"), msgs("s2-m1"));
    await flushAfter(2_000);
    await syncer.onMessages("s2", meta("s2"), msgs("s2-m2"));
    await flushAfter(2_000);
    expect(server.holds("s2-m1")).toBe(true);
    expect(server.holds("s2-m2")).toBe(true);

    expect(authHolds()).toEqual([]);
    expect(failureKinds()).not.toContain("auth");
    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordDeletesRefused).not.toHaveBeenCalled();

    // Kept: the user asked for that conversation to be removed. It is
    // tried again after a wait, and logged as a failure that will retry.
    expect(db.getPendingRemoteDeletes(FIXED_KEY_FP)).toHaveLength(1);
    expect(errorLog().length).toBeGreaterThan(0);
    for (const line of errorLog()) {
      expect(line.replace(/in \d+s\)/, "in Ns)")).toBe(
        `[engram] opt-out delete failed for conv_1 (will retry in Ns): ${NOT_CREATOR}`,
      );
    }
    const tried = server.deletes();
    await flushAfter(HOUR);
    expect(server.deletes()).toBe(tried + 1);
    expect(authHolds()).toEqual([]);

    // Once the server lets it (say, the owner's key), it goes.
    server.deleteError = null;
    await flushAfter(HOUR);
    expect(server.deleted).toEqual(["conv_1"]);
    expect(db.getPendingRemoteDeletes(FIXED_KEY_FP)).toEqual([]);
  });

  it("the control: the same refusal saying forbidden holds everything as a rejected key", async () => {
    await synced("s1");
    const body = JSON.parse(NOT_CREATOR) as { error: string; message: string };
    server.deleteError = () => refusal(JSON.stringify({ ...body, error: "forbidden" }));
    await optOut("s1");

    await syncer.onMessages("s2", meta("s2"), msgs("s2-m1"));
    await flushAfter(2_000);
    expect(server.holds("s2-m1")).toBe(false);
    expect(authHolds()).toHaveLength(1);
    expect(failureKinds()).toContain("auth");
  });
});
