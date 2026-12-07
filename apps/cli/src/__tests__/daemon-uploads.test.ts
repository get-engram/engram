import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { EngramError, type Engram } from "@getengram/sdk";

// status.ts writes the REAL ~/.engram/status.json; exclusions.ts reads the
// real ~/.engram/config.json. Keep both off the developer's machine.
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
import { Syncer } from "../daemon/syncer.js";
import { Parser } from "../daemon/parser.js";
import { CodexParser } from "../daemon/codex-parser.js";
import { accountUploader, type Uploader, type UploadOutcome, type UploadFile } from "../daemon/uploads.js";
import { MAX_KEPT_FILE_BYTES, noteWithId } from "../attachment-notes.js";
import type { ParsedMessage, SessionMeta } from "../daemon/types.js";

// engram#829: on a paid plan, Engram keeps the images and PDFs people put
// in their chats. The daemon queues each file beside its message, uploads
// it right before the message is sent, and the message's note names the
// file's id. A plan that doesn't keep files, or a file Engram won't take,
// leaves the note as it was and the message goes anyway.

/** A PNG of `size` bytes, base64-encoded. */
const pngData = (size: number) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(Math.max(0, size - 8), 0x5a),
  ]).toString("base64");

describe("capture keeps the file beside its note", () => {
  function claude(content: unknown[]): ParsedMessage[] {
    const out: ParsedMessage[] = [];
    const p = new Parser((_s, _m, msgs) => out.push(...msgs));
    p.processLine(
      JSON.stringify({ type: "user", sessionId: "s", message: { role: "user", content } }),
      "/Users/x/.claude/projects/-Users-x-proj/sess.jsonl",
      0,
    );
    p.flush();
    return out;
  }

  function codex(content: unknown[]): ParsedMessage[] {
    const FILE =
      "/Users/x/.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl";
    const out: ParsedMessage[] = [];
    const p = new CodexParser((_s, _m, msgs) => out.push(...msgs));
    p.processLine(
      JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-1111-1111-111111111111", cwd: "/Users/x/proj" } }),
      FILE,
      0,
    );
    p.processLine(JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content } }), FILE, 1);
    return out;
  }

  it("Claude Code: an image in a user turn", () => {
    const data = pngData(4096);
    const [m] = claude([
      { type: "text", text: "why is this red?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
    ]);
    expect(m.content).toBe("why is this red?\n\n[image attached: PNG, 4 KB]");
    expect(m.attachments).toEqual([{ note: "[image attached: PNG, 4 KB]", mediaType: "image/png", data }]);
  });

  it("Claude Code: a PDF keeps its title as the file's name", () => {
    const [m] = claude([
      { type: "document", title: "Q3 report", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x" } },
    ]);
    expect(m.attachments).toEqual([
      { note: m.content, mediaType: "application/pdf", filename: "Q3 report", data: "JVBERi0x" },
    ]);
  });

  it("Claude Code: a file Engram doesn't keep is a note only", () => {
    const [big] = claude([
      { type: "image", source: { type: "base64", media_type: "image/png", data: pngData(MAX_KEPT_FILE_BYTES + 3) } },
    ]);
    expect(big.content).toMatch(/^\[image attached: PNG, 10(\.0)? MB\]$/);
    expect(big.attachments).toBeUndefined();
    const [linked] = claude([{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }]);
    expect(linked.attachments).toBeUndefined();
    const [bmp] = claude([{ type: "image", source: { type: "base64", media_type: "image/bmp", data: "Qk0A" } }]);
    expect(bmp.attachments).toBeUndefined();
  });

  it("Codex: an image sent as a data URL", () => {
    const data = pngData(4096);
    const [m] = codex([
      { type: "input_text", text: "why is this red?" },
      { type: "input_image", image_url: `data:image/png;base64,${data}` },
    ]);
    expect(m.content).toBe("why is this red?\n[image attached: PNG, 4 KB]");
    expect(m.attachments).toEqual([{ note: "[image attached: PNG, 4 KB]", mediaType: "image/png", data }]);
    const [linked] = codex([{ type: "input_image", image_url: "https://example.com/shot.png" }]);
    expect(linked.attachments).toBeUndefined();
  });
});

// ── The queue and the send ──

type StoreParams = { conversationId: string; messages: Array<{ content: string }> };

class FakeServer {
  sends: StoreParams[] = [];
  failNext: Error | null = null;
  private seq = 0;
  client(): Engram {
    return {
      createConversation: async () => ({ conversationId: `conv_${++this.seq}` }),
      store: async (p: StoreParams) => {
        if (this.failNext) {
          const err = this.failNext;
          this.failNext = null;
          throw err;
        }
        this.sends.push(p);
        return { stored: p.messages.length };
      },
      deleteConversation: async () => {},
    } as unknown as Engram;
  }
  get received(): string[] {
    return this.sends.flatMap((p) => p.messages.map((m) => m.content));
  }
}

/** An uploader that answers from a script, and records what it was given. */
class FakeUploads {
  calls: Array<{ conversationId: string; file: UploadFile }> = [];
  answer: (file: UploadFile, n: number) => UploadOutcome | Error = (_f, n) => ({ kind: "kept", id: `att_${n}` });
  uploader: Uploader = async (conversationId, file) => {
    this.calls.push({ conversationId, file });
    const a = this.answer(file, this.calls.length);
    if (a instanceof Error) throw a;
    return a;
  };
}

let dir: string;
let db: DaemonDb;
let server: FakeServer;
let uploads: FakeUploads;
let syncer: Syncer;

const meta = (sessionId: string): SessionMeta => ({
  sessionId,
  projectDir: "myproj",
  cwd: "/work/myproj",
  host: "claude-code",
});

const NOTE = "[image attached: PNG, 4 KB]";

/** A user turn with a screenshot, as the parser hands it over. */
const withShot = (text: string, bytes = 4096, note = NOTE): ParsedMessage => ({
  role: "user",
  content: `${text}\n\n${note}`,
  attachments: [{ note, mediaType: "image/png", data: pngData(bytes) }],
});

const fileRows = (): number => {
  const raw = new Database(join(dir, "daemon.db"), { readonly: true });
  try {
    return (raw.prepare("SELECT count(*) AS n FROM pending_attachments").get() as { n: number }).n;
  } finally {
    raw.close();
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engram-uploads-"));
  db = new DaemonDb(join(dir, "daemon.db"));
  server = new FakeServer();
  uploads = new FakeUploads();
  syncer = new Syncer(db, server.client());
  syncer.setUploader(uploads.uploader);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-05T00:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("daemon.db keeps a file beside its message until it is sent", () => {
  it("stores the bytes, and forgets them once the message is sent", async () => {
    await syncer.onMessages("s1", meta("s1"), [withShot("look")]);
    expect(fileRows()).toBe(1);

    await syncer.flush();
    expect(uploads.calls).toHaveLength(1);
    expect(Buffer.from(uploads.calls[0].file.data)).toEqual(Buffer.from(pngData(4096), "base64"));
    expect(fileRows()).toBe(0);
  });

  it("drops a message's files when the message itself is removed", async () => {
    syncer.setUploader(null);
    await syncer.onMessages("s1", meta("s1"), [withShot("look")]);
    const raw = new Database(join(dir, "daemon.db"));
    try {
      raw.prepare("DELETE FROM pending_messages").run();
    } finally {
      raw.close();
    }
    expect(fileRows()).toBe(0);
  });
});

describe("files are uploaded right before their message is sent (engram#829)", () => {
  it("sends the note with the file's id, uploaded to the message's conversation", async () => {
    await syncer.onMessages("s1", meta("s1"), [withShot("look"), { role: "assistant", content: "it's red" }]);
    await syncer.flush();

    expect(server.received).toEqual([`look\n\n${noteWithId(NOTE, "att_1")}`, "it's red"]);
    expect(uploads.calls[0].conversationId).toBe(server.sends[0].conversationId);
    expect(uploads.calls[0].file.mediaType).toBe("image/png");
  });

  it("gives each of two identical notes in one message its own id", async () => {
    const shot = withShot("a");
    const m: ParsedMessage = {
      role: "user",
      content: `${NOTE} and ${NOTE}`,
      attachments: [shot.attachments![0], { ...shot.attachments![0], data: pngData(4000) }],
    };
    await syncer.onMessages("s1", meta("s1"), [m]);
    await syncer.flush();
    expect(server.received).toEqual([`${noteWithId(NOTE, "att_1")} and ${noteWithId(NOTE, "att_2")}`]);
  });

  it("sends the note as it was when the plan doesn't keep files, and doesn't ask again for an hour", async () => {
    uploads.answer = () => ({ kind: "refused", code: "plan_required", plan: true });
    await syncer.onMessages("s1", meta("s1"), [withShot("one"), withShot("two")]);
    await syncer.flush();

    expect(server.received).toEqual([`one\n\n${NOTE}`, `two\n\n${NOTE}`]);
    expect(uploads.calls).toHaveLength(1);
    expect(fileRows()).toBe(0);

    await syncer.onMessages("s1", meta("s1"), [withShot("three")]);
    await syncer.flush();
    expect(uploads.calls).toHaveLength(1);

    // An upgrade is noticed within the hour.
    uploads.answer = (_f, n) => ({ kind: "kept", id: `att_${n}` });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await syncer.onMessages("s1", meta("s1"), [withShot("four")]);
    await syncer.flush();
    expect(server.received.at(-1)).toBe(`four\n\n${noteWithId(NOTE, "att_2")}`);
  });

  it("goes on to the next file when Engram won't take one", async () => {
    uploads.answer = (_f, n) =>
      n === 1 ? { kind: "refused", code: "file_too_large", plan: false } : { kind: "kept", id: `att_${n}` };
    await syncer.onMessages("s1", meta("s1"), [withShot("one"), withShot("two")]);
    await syncer.flush();
    expect(server.received).toEqual([`one\n\n${NOTE}`, `two\n\n${noteWithId(NOTE, "att_2")}`]);
  });

  it("keeps everything queued when the upload fails, and sends it all on the next try", async () => {
    uploads.answer = () => new EngramError("File upload failed: 503 unavailable", undefined, 503);
    await syncer.onMessages("s1", meta("s1"), [withShot("look")]);
    await syncer.flush();

    expect(server.sends).toHaveLength(0);
    expect(db.getPendingCount()).toBe(1);
    expect(fileRows()).toBe(1);

    uploads.answer = (_f, n) => ({ kind: "kept", id: `att_${n}` });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await syncer.flush();
    expect(server.received).toEqual([`look\n\n${noteWithId(NOTE, "att_2")}`]);
    expect(db.getPendingCount()).toBe(0);
  });

  it("uploads nothing for a note that isn't in the text any more", async () => {
    const m = withShot("look");
    m.content = "look";
    await syncer.onMessages("s1", meta("s1"), [m]);
    await syncer.flush();
    expect(uploads.calls).toHaveLength(0);
    expect(server.received).toEqual(["look"]);
  });

  it("with no uploader, sends notes only and forgets the files", async () => {
    syncer.setUploader(null);
    await syncer.onMessages("s1", meta("s1"), [withShot("look")]);
    await syncer.flush();
    expect(server.received).toEqual([`look\n\n${NOTE}`]);
    expect(fileRows()).toBe(0);
  });
});

describe("accountUploader", () => {
  const file: UploadFile = { mediaType: "image/png", filename: "shot.png", data: new Uint8Array([1, 2, 3]) };
  let fetchMock: ReturnType<typeof vi.fn>;
  const answer = (status: number, body: unknown) =>
    fetchMock.mockResolvedValueOnce(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    );

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const upload = accountUploader("ek_test_example", "https://engram.example.com");

  it("posts the bytes with the key, to the conversation, and reads the id", async () => {
    answer(201, { id: "att_abc" });
    await expect(upload("conv_1", file)).resolves.toEqual({ kind: "kept", id: "att_abc" });

    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe(
      "https://engram.example.com/api/attachments?conversation_id=conv_1&filename=shot.png",
    );
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer ek_test_example");
    expect(new Uint8Array(await (init.body as Blob).arrayBuffer())).toEqual(file.data);
  });

  it("takes the same bytes sent again as kept, with their id", async () => {
    answer(200, { id: "att_abc", existing: true });
    await expect(upload("conv_1", file)).resolves.toEqual({ kind: "kept", id: "att_abc" });
  });

  it("tells the account's refusals from the file's", async () => {
    answer(402, { error: "plan_required" });
    answer(402, { error: "attachment_storage_full" });
    answer(413, { error: "file_too_large" });
    answer(415, { error: "unsupported_type" });
    answer(404, { error: "not_found" });
    expect(await upload("c", file)).toEqual({ kind: "refused", code: "plan_required", plan: true });
    expect(await upload("c", file)).toEqual({ kind: "refused", code: "attachment_storage_full", plan: true });
    expect(await upload("c", file)).toEqual({ kind: "refused", code: "file_too_large", plan: false });
    expect(await upload("c", file)).toEqual({ kind: "refused", code: "unsupported_type", plan: false });
    expect(await upload("c", file)).toEqual({ kind: "no_conversation" });
  });

  it("throws what waiting can fix, with its status", async () => {
    answer(503, "<html>Service Unavailable</html>");
    answer(401, { error: "unauthorized" });
    await expect(upload("c", file)).rejects.toMatchObject({ status: 503 });
    await expect(upload("c", file)).rejects.toBeInstanceOf(EngramError);
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(upload("c", file)).rejects.toThrow(/File upload failed: fetch failed/);
  });
});
