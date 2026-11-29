import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as zlib from "node:zlib";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The watcher records capture stalls in the REAL ~/.engram/status.json.
vi.mock("../daemon/status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/status.js")>()),
  recordCaptureStall: vi.fn(),
  recordCaptureResumed: vi.fn(),
}));

import { DaemonDb } from "../daemon/db.js";
import { DshParser, dshGeneration } from "../daemon/dsh-parser.js";
import { createDshAdapter } from "../daemon/adapters.js";
import { Watcher } from "../daemon/watcher.js";
import { frameLength, zstdDecoder } from "../daemon/zstd-frames.js";
import type { OnMessages, ParsedMessage, SessionMeta } from "../daemon/types.js";

// DeepSeek Harness session capture (engram#800).

type Emitted = { sessionId: string; meta: SessionMeta; messages: ParsedMessage[] };

function collector() {
  const out: Emitted[] = [];
  const onMessages: OnMessages = (sessionId, meta, messages) =>
    out.push({ sessionId, meta, messages });
  return { out, onMessages };
}
const texts = (out: Emitted[]) => out.flatMap((o) => o.messages.map((m) => `${m.role}:${m.content}`));

const header = (id: string, extra: Record<string, unknown> = {}) => ({
  type: "session",
  version: 1,
  id,
  cwd: "/work/app",
  ...extra,
});
const user = (seq: number, text: string, kind = "user") => ({
  type: "user/message",
  seq,
  data: { source: { kind }, content: [{ type: "text", text }] },
});
const asst = (seq: number, text: string) => ({
  type: "assistant/message",
  seq,
  data: {
    message: {
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking..." },
        { type: "text", text },
      ],
    },
  },
});
const tool = (seq: number) => ({ type: "tool/result", seq, data: { output: "ls output" } });

describe("DshParser", () => {
  function run(lines: unknown[], path = "/s/--w--/sid/session.jsonl.zstd") {
    const { out, onMessages } = collector();
    const p = new DshParser(onMessages);
    lines.forEach((l, i) => p.processLine(JSON.stringify(l), path, i));
    return { out, p };
  }

  it("keeps what the person typed and the assistant's text", () => {
    const { out } = run([
      header("s1"),
      user(1, "fix the bug"),
      user(2, "<system-reminder>", "system"),
      tool(3),
      asst(4, "Fixed it."),
    ]);
    expect(texts(out)).toEqual(["user:fix the bug", "assistant:Fixed it."]);
    expect(out[0].sessionId).toBe("s1");
    expect(out[0].meta).toMatchObject({ host: "deepseek-harness", cwd: "/work/app", projectDir: "/work/app" });
  });

  it("takes a plain-string user content as it is", () => {
    const { out } = run([header("s1"), { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: "hello" } }]);
    expect(texts(out)).toEqual(["user:hello"]);
  });

  it("skips a fork's copy of its parent's events", () => {
    const { out } = run([
      header("child", { parentSession: "parent", seedLength: 3 }),
      user(1, "parent question"),
      asst(2, "parent answer"),
      user(3, "child question"),
    ]);
    expect(texts(out)).toEqual(["user:child question"]);
    expect(out[0].sessionId).toBe("child");
  });

  it("never delivers a seq twice (a migration repeats the log)", () => {
    const { out, p } = run([header("s1"), user(1, "a"), asst(2, "b")]);
    const v2 = "/s/--w--/sid/session.v2.jsonl.zstd";
    [header("s1"), user(1, "a"), asst(2, "b"), user(3, "c")].forEach((l, i) =>
      p.processLine(JSON.stringify(l), v2, i),
    );
    expect(texts(out)).toEqual(["user:a", "assistant:b", "user:c"]);
  });

  it("restoreLine learns what was delivered without emitting", () => {
    const { out, onMessages } = collector();
    const p = new DshParser(onMessages);
    const f = "/s/--w--/sid/session.jsonl";
    p.restoreLine(JSON.stringify(header("s1")), f);
    p.restoreLine(JSON.stringify(user(1, "old")), f);
    p.processLine(JSON.stringify(user(1, "old")), f, 0);
    p.processLine(JSON.stringify(asst(2, "new")), f, 0);
    expect(texts(out)).toEqual(["assistant:new"]);
    expect(out[0].sessionId).toBe("s1");
  });

  it("falls back to the directory name for the session id", () => {
    const { out } = run([user(1, "no header")], "/s/--w--/the-id/session.jsonl");
    expect(out[0].sessionId).toBe("the-id");
  });

  it("names generations", () => {
    expect(dshGeneration("/x/session.jsonl.zstd")).toBe(0);
    expect(dshGeneration("/x/session.v3.jsonl")).toBe(3);
    expect(dshGeneration("/x/session.jsonl.zstd.tmp")).toBeNull();
    expect(dshGeneration("/x/other.jsonl")).toBeNull();
  });
});

// Two checksummed frames made by Node 24's zstdCompressSync: the header line
// (53 bytes), then a user message (98 bytes).
const FIXTURE = Buffer.from(
  "28b52ffd24284101007b2274797065223a2273657373696f6e222c226964223a227331222c22637764223a222f77227d0a2f53d256" +
    "28b52ffd246aad02000245111890b739b455b7c8feefff5976928055ff45690530d753010ec3eeb14689f1ac84ab81d6744dcaf8d6" +
    "2721c0cd622addd045cbf115e8c1d3e72325f301623d99d11714d42d0400aa5138a1a8a992b856290389d71b07",
  "hex",
);

describe("frameLength", () => {
  it("walks concatenated frames", () => {
    expect(frameLength(FIXTURE, 0)).toBe(53);
    expect(frameLength(FIXTURE, 53)).toBe(98);
    expect(frameLength(FIXTURE, 151)).toBeNull();
  });

  it("reports a torn frame as incomplete, at every cut", () => {
    for (let cut = 54; cut < FIXTURE.length; cut++) {
      expect(frameLength(FIXTURE.subarray(0, cut), 53)).toBeNull();
    }
  });

  it("steps over a skippable frame", () => {
    const skip = Buffer.from("502a4d1803000000aabbcc", "hex");
    expect(frameLength(Buffer.concat([skip, FIXTURE]), 0)).toBe(11);
  });

  it("throws where no frame starts", () => {
    expect(() => frameLength(Buffer.from('{"type":"session"}\n'), 0)).toThrow(/no zstd frame/);
  });
});

const decoder = zstdDecoder();

describe.skipIf(!decoder)("DeepSeek Harness capture (Node with zstd)", () => {
  let root: string;
  let sessions: string;
  const opened: DaemonDb[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "engram-dsh-"));
    sessions = join(root, "sessions");
  });
  afterEach(() => {
    for (const db of opened.splice(0)) db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const openDb = () => {
    const db = new DaemonDb(join(root, "daemon.db"));
    opened.push(db);
    return db;
  };
  const sessionDir = (id: string) => {
    const d = join(sessions, "--work-app--", id);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const frame = (...events: unknown[]) =>
    zlib.zstdCompressSync(
      Buffer.from(events.map((e) => JSON.stringify(e) + "\n").join("")),
      { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } },
    );
  function watcher(db: DaemonDb, onMessages: OnMessages) {
    const w = new Watcher(db, onMessages, createDshAdapter(sessions));
    return (path: string) => (w as unknown as { processFile(p: string): void }).processFile(path);
  }

  it("reads whole frames and waits out a torn one", () => {
    const file = join(sessionDir("s1"), "session.jsonl.zstd");
    writeFileSync(file, Buffer.concat([frame(header("s1")), frame(user(1, "one"), asst(2, "two"))]));
    const db = openDb();
    const { out, onMessages } = collector();
    const read = watcher(db, onMessages);
    read(file);
    expect(texts(out)).toEqual(["user:one", "assistant:two"]);

    const next = frame(user(3, "three"));
    appendFileSync(file, next.subarray(0, 10));
    read(file);
    expect(texts(out)).toHaveLength(2);
    appendFileSync(file, next.subarray(10));
    read(file);
    expect(texts(out)).toEqual(["user:one", "assistant:two", "user:three"]);
  });

  it("resumes in a new process with the session id from the header", () => {
    const file = join(sessionDir("dir-name"), "session.jsonl.zstd");
    writeFileSync(file, Buffer.concat([frame(header("real-id")), frame(user(1, "one"))]));
    const db = openDb();
    watcher(db, () => {})(file);

    appendFileSync(file, frame(asst(2, "two")));
    const { out, onMessages } = collector();
    watcher(db, onMessages)(file);
    expect(texts(out)).toEqual(["assistant:two"]);
    expect(out[0].sessionId).toBe("real-id");
  });

  it("captures a migrated generation's new events only, across a restart", () => {
    const d = sessionDir("s1");
    const v0 = join(d, "session.jsonl.zstd");
    writeFileSync(v0, Buffer.concat([frame(header("s1")), frame(user(1, "one"), asst(2, "two"))]));
    const db = openDb();
    watcher(db, () => {})(v0);

    const v2 = join(d, "session.v2.jsonl.zstd");
    writeFileSync(
      v2,
      Buffer.concat([frame(header("s1")), frame(user(1, "one"), asst(2, "two")), frame(user(3, "three"))]),
    );
    const adapter = createDshAdapter(sessions);
    expect(adapter.isTranscript!(v0)).toBe(false);
    expect(adapter.isTranscript!(v2)).toBe(true);

    const { out, onMessages } = collector();
    watcher(db, onMessages)(v2);
    expect(texts(out)).toEqual(["user:three"]);
  });

  it("ignores files that aren't session logs", () => {
    const adapter = createDshAdapter(sessions);
    const d = sessionDir("s1");
    expect(adapter.isTranscript!(join(d, "session.jsonl.zstd"))).toBe(true);
    expect(adapter.isTranscript!(join(d, "session.jsonl.zstd.lock"))).toBe(false);
    expect(adapter.isTranscript!(join(sessions, "session.jsonl.zstd"))).toBe(false);
    expect(adapter.isTranscript!(join(d, "sub", "session.jsonl.zstd"))).toBe(false);
  });
});
