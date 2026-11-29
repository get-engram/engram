import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { decompress } from "fzstd";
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
import { decodeFrame, frameLength, readZstdFrames } from "../daemon/zstd-frames.js";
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

// Shaped like dsh's own logs: its header keys, and no `seq` on events.
const header = (id: string, extra: Record<string, unknown> = {}) => ({
  type: "session",
  version: 4,
  id,
  createdAt: 1764370000000,
  cwd: "/work/app",
  isSeeded: false,
  delegationDepth: 0,
  ...extra,
});
const user = (text: string, kind = "user") => ({
  type: "user/message",
  data: { source: { kind }, content: [{ type: "text", text }] },
});
const asst = (text: string) => ({
  type: "assistant/message",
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
const tool = () => ({ type: "tool/result", data: { output: "ls output" } });
const endSeed = (inherited?: boolean) => ({
  type: "session/end-seed",
  data: inherited === undefined ? {} : { inherited },
});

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
      user("fix the bug"),
      user("<system-reminder>", "system"),
      tool(),
      asst("Fixed it."),
    ]);
    expect(texts(out)).toEqual(["user:fix the bug", "assistant:Fixed it."]);
    expect(out[0].sessionId).toBe("s1");
    expect(out[0].meta).toMatchObject({ host: "deepseek-harness", cwd: "/work/app", projectDir: "/work/app" });
  });

  it("takes a plain-string user content as it is", () => {
    const { out } = run([header("s1"), { type: "user/message", data: { source: { kind: "user" }, content: "hello" } }]);
    expect(texts(out)).toEqual(["user:hello"]);
  });

  it("matches a migrated generation by content, not position", () => {
    const { out, p } = run([header("s1"), user("a"), asst("b"), user("a")]);
    // The upgrade wrote the log again, reordered; then the session went on,
    // and the person typed "a" a third time.
    const v2 = "/s/--w--/sid/session.v2.jsonl.zstd";
    [header("s1"), user("a"), user("a"), asst("b"), user("c"), user("a")].forEach((l, i) =>
      p.processLine(JSON.stringify(l), v2, i),
    );
    expect(texts(out)).toEqual(["user:a", "assistant:b", "user:a", "user:c", "user:a"]);
  });

  it("restoreLine learns what an older generation delivered, without emitting", () => {
    const { out, onMessages } = collector();
    const p = new DshParser(onMessages);
    const v0 = "/s/--w--/sid/session.jsonl";
    p.restoreLine(JSON.stringify(header("s1")), v0, 0);
    p.restoreLine(JSON.stringify(user("old")), v0, 1);
    const v4 = "/s/--w--/sid/session.v4.jsonl";
    [header("s1"), user("old"), asst("new")].forEach((l, i) => p.processLine(JSON.stringify(l), v4, i));
    expect(texts(out)).toEqual(["assistant:new"]);
    expect(out[0].sessionId).toBe("s1");
  });

  it("falls back to the directory name for the session id", () => {
    const { out } = run([user("no header")], "/s/--w--/the-id/session.jsonl");
    expect(out[0].sessionId).toBe("the-id");
  });

  it("sends one frame's messages as one batch", () => {
    const { out } = run([header("s1")]);
    const { out: out2, onMessages } = collector();
    const p = new DshParser(onMessages);
    const unit = [header("s1"), user("a"), tool(), asst("b")].map((e) => JSON.stringify(e)).join("\n");
    p.processLine(unit, "/s/--w--/sid/session.jsonl.zstd", 0);
    expect(out).toEqual([]);
    expect(out2).toHaveLength(1);
    expect(texts(out2)).toEqual(["user:a", "assistant:b"]);
  });

  it("a batch that couldn't be queued is sent whole on the retry", () => {
    let fail = true;
    const { out, onMessages } = collector();
    const p = new DshParser((s, m, msgs) => {
      if (fail) throw new Error("queue full");
      onMessages(s, m, msgs);
    });
    const f = "/s/--w--/sid/session.jsonl.zstd";
    const unit = [user("a"), asst("b")].map((e) => JSON.stringify(e)).join("\n");
    expect(() => p.processLine(unit, f, 0)).toThrow("queue full");
    fail = false;
    p.processLine(unit, f, 0);
    expect(out).toHaveLength(1);
    expect(texts(out)).toEqual(["user:a", "assistant:b"]);
  });

  it("names generations", () => {
    expect(dshGeneration("/x/session.jsonl.zstd")).toBe(0);
    expect(dshGeneration("/x/session.v3.jsonl")).toBe(3);
    expect(dshGeneration("/x/session.jsonl.zstd.tmp")).toBeNull();
    expect(dshGeneration("/x/session.v0.jsonl")).toBeNull(); // not canonical in dsh
    expect(dshGeneration("/x/other.jsonl")).toBeNull();
  });
});

/** A zstd frame holding `events` as one raw (stored) block: valid zstd that
 *  any Node can write, so these tests don't need a compressor. */
function rawFrame(...events: unknown[]): Buffer {
  const data = Buffer.from(events.map((e) => JSON.stringify(e) + "\n").join(""));
  const head = Buffer.alloc(4 + 1 + 4 + 3);
  head.writeUInt32LE(0xfd2fb528, 0);
  head[4] = 0xa0; // single segment, 4-byte content size, no checksum
  head.writeUInt32LE(data.length, 5);
  const block = 1 | (data.length << 3); // last block, raw
  head[9] = block & 0xff;
  head[10] = (block >> 8) & 0xff;
  head[11] = (block >> 16) & 0xff;
  return Buffer.concat([head, data]);
}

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

  it("decodes compressed frames with the pure-JS fallback too", () => {
    const a = FIXTURE.subarray(0, 53);
    const b = FIXTURE.subarray(53);
    for (const decode of [decodeFrame, (f: Buffer) => Buffer.from(decompress(f))]) {
      expect(JSON.parse(decode(a).toString())).toMatchObject({ type: "session", id: "s1" });
      expect(JSON.parse(decode(b).toString())).toMatchObject({ type: "user/message", seq: 1 });
    }
  });

  it("throws where no frame starts", () => {
    expect(() => frameLength(Buffer.from('{"type":"session"}\n'), 0)).toThrow(/no zstd frame/);
  });
});

describe("DeepSeek Harness capture", () => {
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
  const frame = rawFrame;
  function watcher(db: DaemonDb, onMessages: OnMessages) {
    const w = new Watcher(db, onMessages, createDshAdapter(sessions));
    return (path: string) => (w as unknown as { processFile(p: string): void }).processFile(path);
  }

  it("reads whole frames and waits out a torn one", () => {
    const file = join(sessionDir("s1"), "session.jsonl.zstd");
    writeFileSync(file, Buffer.concat([frame(header("s1")), frame(user("one"), asst("two"))]));
    const db = openDb();
    const { out, onMessages } = collector();
    const read = watcher(db, onMessages);
    read(file);
    expect(texts(out)).toEqual(["user:one", "assistant:two"]);

    const next = frame(user("three"));
    appendFileSync(file, next.subarray(0, 10));
    read(file);
    expect(texts(out)).toHaveLength(2);
    appendFileSync(file, next.subarray(10));
    read(file);
    expect(texts(out)).toEqual(["user:one", "assistant:two", "user:three"]);
  });

  it("resumes in a new process with the session id from the header", () => {
    const file = join(sessionDir("dir-name"), "session.jsonl.zstd");
    writeFileSync(file, Buffer.concat([frame(header("real-id")), frame(user("one"))]));
    const db = openDb();
    watcher(db, () => {})(file);

    appendFileSync(file, frame(asst("two")));
    const { out, onMessages } = collector();
    watcher(db, onMessages)(file);
    expect(texts(out)).toEqual(["assistant:two"]);
    expect(out[0].sessionId).toBe("real-id");
  });

  it("captures a migrated generation's new events only, across a restart", () => {
    const d = sessionDir("s1");
    const v0 = join(d, "session.jsonl.zstd");
    writeFileSync(v0, Buffer.concat([frame(header("s1")), frame(user("one"), asst("two"))]));
    const db = openDb();
    watcher(db, () => {})(v0);

    const v2 = join(d, "session.v2.jsonl.zstd");
    writeFileSync(
      v2,
      Buffer.concat([frame(header("s1")), frame(user("one"), asst("two")), frame(user("three"))]),
    );
    const adapter = createDshAdapter(sessions);
    expect(adapter.isTranscript!(v0)).toBe(false);
    expect(adapter.isTranscript!(v2)).toBe(true);

    const { out, onMessages } = collector();
    watcher(db, onMessages)(v2);
    expect(texts(out)).toEqual(["user:three"]);
  });

  it("reads the compressed fixture as two frames", () => {
    const file = join(sessionDir("s1"), "session.jsonl.zstd");
    writeFileSync(file, FIXTURE);
    const fd = openSync(file, "r");
    try {
      const { lines, end } = readZstdFrames(fd, 0, FIXTURE.length);
      expect(lines.map((l) => l.offset)).toEqual([0, 53]);
      expect(end).toBe(FIXTURE.length);
    } finally {
      closeSync(fd);
    }
  });

  it("skips a fork's inherited prefix, up to its own end-of-seed marker", () => {
    // dsh copies the parent's events in, ancestors' markers included; the
    // fork's prefix ends at the LAST inherited marker. A plain `{}` marker
    // isn't a cut.
    const file = join(sessionDir("child"), "session.v4.jsonl");
    const events = [
      header("child", { parentSession: "parent", isSeeded: true, delegationDepth: 1 }),
      user("grandparent question"),
      endSeed(true),
      user("parent question"),
      asst("parent answer"),
      endSeed(true),
      endSeed(),
      user("child question"),
      asst("child answer"),
    ];
    writeFileSync(file, events.map((e) => JSON.stringify(e) + "\n").join(""));
    const db = openDb();
    const { out, onMessages } = collector();
    watcher(db, onMessages)(file);
    expect(texts(out)).toEqual(["user:child question", "assistant:child answer"]);
    expect(out[0].sessionId).toBe("child");

    // Still cut after a restart part-way in.
    appendFileSync(file, JSON.stringify(user("later")) + "\n");
    const again = collector();
    watcher(db, again.onMessages)(file);
    expect(texts(again.out)).toEqual(["user:later"]);
  });

  it("cuts a compressed fork inside the frame dsh seeded it with", () => {
    const file = join(sessionDir("child"), "session.v4.jsonl.zstd");
    writeFileSync(
      file,
      Buffer.concat([
        frame(header("child", { isSeeded: true })),
        frame(user("parent question"), asst("parent answer"), endSeed(true), user("child question")),
        frame(asst("child answer")),
      ]),
    );
    const { out, onMessages } = collector();
    watcher(openDb(), onMessages)(file);
    expect(texts(out)).toEqual(["user:child question", "assistant:child answer"]);
  });

  it("an unseeded session's end-seed marker cuts nothing", () => {
    const file = join(sessionDir("s1"), "session.v4.jsonl");
    const events = [header("s1"), user("one"), endSeed(), asst("two")];
    writeFileSync(file, events.map((e) => JSON.stringify(e) + "\n").join(""));
    const { out, onMessages } = collector();
    watcher(openDb(), onMessages)(file);
    expect(texts(out)).toEqual(["user:one", "assistant:two"]);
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
