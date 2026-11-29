import * as zlib from "node:zlib";
import { readSync } from "node:fs";
import { decompress as fzstdDecompress } from "fzstd";
import type { FileLine } from "./watcher.js";

// DeepSeek Harness writes session logs as a concatenation of independent,
// checksummed Zstandard frames: one holding the header line, then one per
// durable append batch (engram#800). A frame is the unit of commit — a torn
// last frame is an append that never completed, and dsh truncates it away
// on repair — so this reads complete frames only, and every offset it hands
// out is a frame boundary.
//
// Node's one-shot zstdDecompressSync stops after the first frame, so frames
// are found here by walking their headers (RFC 8878 §3.1.1) without
// decoding blocks, then decoded one at a time. Each frame is handed on as
// one unit: its messages are queued together or not at all, so a failed
// queue write retries the frame without repeating any of it.

const ZSTD_MAGIC = 0xfd2fb528;
/** Skippable frames: 0x184D2A50–0x184D2A5F. */
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;

type ZstdDecompress = (frame: Buffer) => Buffer;

const native = (zlib as unknown as { zstdDecompressSync?: ZstdDecompress }).zstdDecompressSync;

/** Decodes one frame: Node's built-in decoder (Node ≥ 22.15 / 23.8), else
 *  fzstd's pure-JS one, so every supported Node can read dsh logs. */
export const decodeFrame: ZstdDecompress =
  typeof native === "function"
    ? (frame) => native(frame)
    : (frame) => {
        const out = fzstdDecompress(frame);
        return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
      };

/**
 * Byte length of the frame starting at `p`, or null when `buf` ends before
 * the frame does (still being written, or torn). Throws when `p` doesn't
 * start a frame: the file isn't a zstd frame stream, or is corrupt.
 */
export function frameLength(buf: Buffer, p: number): number | null {
  const len = buf.length;
  if (p + 4 > len) return null;
  const magic = buf.readUInt32LE(p);
  if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
    if (p + 8 > len) return null;
    const total = 8 + buf.readUInt32LE(p + 4);
    return p + total > len ? null : total;
  }
  if (magic !== ZSTD_MAGIC) {
    throw new Error(`no zstd frame at byte ${p}`);
  }
  let q = p + 4;
  if (q >= len) return null;
  const fhd = buf[q++];
  if (fhd & 0x08) throw new Error(`bad zstd frame header at byte ${p}`);
  const fcsFlag = fhd >> 6;
  const singleSegment = (fhd >> 5) & 1;
  const hasChecksum = (fhd >> 2) & 1;
  const dictIdFlag = fhd & 3;
  q += singleSegment ? 0 : 1; // window descriptor
  q += [0, 1, 2, 4][dictIdFlag];
  q += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
  for (;;) {
    if (q + 3 > len) return null;
    const header = buf[q] | (buf[q + 1] << 8) | (buf[q + 2] << 16);
    q += 3;
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    if (type === 3) throw new Error(`bad zstd block at byte ${q - 3}`);
    q += type === 1 ? 1 : size; // RLE blocks carry one byte
    if (q > len) return null;
    if (last) break;
  }
  q += hasChecksum ? 4 : 0;
  return q > len ? null : q - p;
}

/**
 * Every complete frame lying wholly within [start, end) of an open file, as
 * one unit each: its decoded text (lines joined by "\n") at its offset.
 * `end` is just past the last complete frame (`start` when there is none).
 * `start` must be a frame boundary — every offset this returns is one.
 */
export function readZstdFrames(
  fd: number,
  start: number,
  end: number,
  decode: ZstdDecompress = decodeFrame,
): { lines: FileLine[]; end: number } {
  if (end <= start) return { lines: [], end: start };
  const buf = Buffer.alloc(end - start);
  const bytes = buf.subarray(0, readSync(fd, buf, 0, buf.length, start));

  const lines: FileLine[] = [];
  let p = 0;
  for (;;) {
    const n = frameLength(bytes, p);
    if (n === null) break;
    const frame = bytes.subarray(p, p + n);
    // Skippable frames hold no content.
    if (frame.readUInt32LE(0) === ZSTD_MAGIC) {
      const text = decode(frame).toString("utf-8");
      if (text.trim()) lines.push({ text, offset: start + p });
    }
    p += n;
  }
  return { lines, end: start + p };
}
