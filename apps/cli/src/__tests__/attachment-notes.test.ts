import { describe, it, expect } from "vitest";
import { Parser } from "../daemon/parser.js";
import { CodexParser } from "../daemon/codex-parser.js";
import type { ParsedMessage } from "../daemon/types.js";
import { linearize, linearizeClaude } from "../commands/import.js";
import { attachmentNote, dataUrlDetails, formatOf, sizeText } from "../attachment-notes.js";

// A file in a conversation leaves a note, and the words typed beside it
// are kept (engram#808).

describe("attachmentNote", () => {
  it("lists what is known and skips what isn't", () => {
    expect(attachmentNote("image", ["PNG", "312 KB"])).toBe("[image attached: PNG, 312 KB]");
    expect(attachmentNote("file", ["report.pdf", ""])).toBe("[file attached: report.pdf]");
    expect(attachmentNote("image", [undefined, ""])).toBe("[image attached]");
  });

  it("keeps a name from closing the note or breaking its line", () => {
    expect(attachmentNote("file", ["a]b\nc.pdf"])).toBe("[file attached: a b c.pdf]");
    expect(attachmentNote("file", ["x".repeat(500)]).length).toBeLessThan(150);
  });

  it("writes sizes and formats the way people do", () => {
    expect(sizeText(319_488)).toBe("312 KB");
    expect(sizeText(1_258_291)).toBe("1.2 MB");
    expect(sizeText(0)).toBe("");
    expect(sizeText("12")).toBe("");
    expect(formatOf("application/pdf")).toBe("PDF");
    expect(dataUrlDetails("data:image/png;base64," + "A".repeat(4000))).toEqual({ format: "PNG", bytes: 3000 });
    expect(dataUrlDetails("https://example.com/a.png")).toBeNull();
  });
});

describe("Claude Code capture: a document block", () => {
  function parse(content: unknown[]): ParsedMessage[] {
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

  it("leaves a note beside the typed text, and no payload", () => {
    const [user] = parse([
      { type: "text", text: "summarise this" },
      {
        type: "document",
        title: "Q3 report",
        source: { type: "base64", media_type: "application/pdf", data: "A".repeat(400_000) },
      },
    ]);
    expect(user.content).toBe("summarise this\n\n[file attached: Q3 report, PDF, 293 KB]");
  });

  it("keeps a turn that is only a document", () => {
    const msgs = parse([{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AAAA" } }]);
    expect(msgs.map((m) => m.content)).toEqual(["[file attached: PDF, 3 B]"]);
  });
});

describe("Codex capture: an image item", () => {
  const FILE = "/Users/x/.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl";
  function parse(content: unknown[]): ParsedMessage[] {
    const out: ParsedMessage[] = [];
    const p = new CodexParser((_s, _m, msgs) => out.push(...msgs));
    p.processLine(
      JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-1111-1111-111111111111", cwd: "/Users/x/proj" } }),
      FILE,
      0,
    );
    p.processLine(
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content } }),
      FILE,
      1,
    );
    return out;
  }

  it("leaves a note beside the typed text", () => {
    const [m] = parse([
      { type: "input_text", text: "why is this red?" },
      { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(4096) },
    ]);
    expect(m.content).toBe("why is this red?\n[image attached: PNG, 3 KB]");
  });

  it("keeps a message that is only an image", () => {
    const msgs = parse([{ type: "input_image", image_url: "https://example.com/shot.png" }]);
    expect(msgs.map((m) => m.content)).toEqual(["[image attached]"]);
  });

  it("still skips Codex's own context blocks", () => {
    expect(parse([{ type: "input_text", text: "<environment_context>…</environment_context>" }])).toEqual([]);
  });
});

describe("engram import: ChatGPT", () => {
  const convo = (message: unknown) => ({
    current_node: "n1",
    mapping: { n1: { parent: null, message } },
  });

  it("keeps the text typed next to an image", () => {
    const out = linearize(
      convo({
        author: { role: "user" },
        content: {
          content_type: "multimodal_text",
          parts: [
            { content_type: "image_asset_pointer", asset_pointer: "file-service://file-abc", size_bytes: 319_488 },
            "what does this chart show?",
          ],
        },
      }) as never,
    );
    expect(out).toEqual([{ role: "user", content: "what does this chart show?\n[image attached: 312 KB]" }]);
  });

  it("names uploaded files once, from the attachment list", () => {
    const out = linearize(
      convo({
        author: { role: "user" },
        content: {
          content_type: "multimodal_text",
          parts: [{ content_type: "image_asset_pointer", size_bytes: 1000 }, "see both"],
        },
        metadata: {
          attachments: [
            { name: "shot.png", mime_type: "image/png", size: 1000 },
            { name: "notes.pdf", mime_type: "application/pdf", size: 2_097_152 },
          ],
        },
      }) as never,
    );
    expect(out[0].content).toBe("see both\n[image attached: shot.png, 1000 B]\n[file attached: notes.pdf, 2.0 MB]");
  });

  it("leaves a plain text message as it was", () => {
    const out = linearize(
      convo({ author: { role: "assistant" }, content: { content_type: "text", parts: ["hello"] } }) as never,
    );
    expect(out).toEqual([{ role: "assistant", content: "hello" }]);
  });

  it("still skips other kinds of message", () => {
    const out = linearize(
      convo({ author: { role: "assistant" }, content: { content_type: "code", text: "print(1)" } }) as never,
    );
    expect(out).toEqual([]);
  });
});

describe("engram import: Claude", () => {
  it("notes attachments and files, each once", () => {
    const out = linearizeClaude({
      chat_messages: [
        {
          sender: "human",
          text: "compare these",
          attachments: [{ file_name: "a.txt", file_size: 2048, file_type: "txt" }],
          files: [{ file_name: "a.txt" }, { file_name: "photo.jpg" }],
        },
      ],
    });
    expect(out).toEqual([
      { role: "user", content: "compare these\n[file attached: a.txt, 2 KB]\n[image attached: photo.jpg]" },
    ]);
  });

  it("keeps a message that holds only a file", () => {
    const out = linearizeClaude({ chat_messages: [{ sender: "human", text: "", files: [{ file_name: "scan.pdf" }] }] });
    expect(out).toEqual([{ role: "user", content: "[file attached: scan.pdf]" }]);
  });
});
