// Engram stores text. A file in a conversation can't be kept, but it must
// not vanish either: "what is wrong with this?" means nothing once the
// screenshot beside it is gone without a trace. These build the short note
// left in a file's place (engram#808).

/** A byte count as people write it: "312 KB", "1.2 MB". Empty when unknown. */
export function sizeText(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Bytes a base64 string decodes to: 3 per 4 characters, close enough to show scale. */
export function base64Bytes(data: unknown): number {
  return typeof data === "string" ? Math.floor((data.length * 3) / 4) : 0;
}

/** "image/png" → "PNG", "application/pdf" → "PDF". Empty when there is no type. */
export function formatOf(mediaType: unknown): string {
  if (typeof mediaType !== "string") return "";
  const sub = mediaType.split(";")[0].split("/").pop() ?? "";
  return sub.trim().toUpperCase();
}

/** Most characters of a file's name a note carries. */
const NAME_MOST = 120;

/**
 * The note left where a file was: `[image attached: PNG, 312 KB]`,
 * `[file attached: report.pdf, 1.2 MB]`, or `[image attached]` when nothing
 * is known of it. A name can't close the note early or break its line.
 */
export function attachmentNote(
  kind: "image" | "file",
  details: ReadonlyArray<string | null | undefined> = [],
): string {
  const said = details
    .map((d) => (typeof d === "string" ? d.replace(/[\][\r\n]+/g, " ").trim().slice(0, NAME_MOST) : ""))
    .filter(Boolean);
  return said.length > 0 ? `[${kind} attached: ${said.join(", ")}]` : `[${kind} attached]`;
}

/** What a `data:` URL holds: its format and decoded size. Null for any other URL. */
export function dataUrlDetails(url: unknown): { format: string; bytes: number } | null {
  if (typeof url !== "string" || !url.startsWith("data:")) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const head = url.slice(5, comma);
  const payload = url.length - comma - 1;
  return {
    format: formatOf(head.split(";")[0]),
    bytes: /;base64$/i.test(head) ? Math.floor((payload * 3) / 4) : payload,
  };
}
