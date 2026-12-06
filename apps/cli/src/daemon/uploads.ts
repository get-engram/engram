import { EngramError } from "@getengram/sdk";

/**
 * Uploading a file a message holds, so Engram keeps it on a paid plan
 * (engram#829). The SDK speaks MCP only; files go to the REST API:
 * `POST /api/attachments?conversation_id=…&filename=…` with the bytes as
 * the body. The same bytes sent to the same conversation again answer with
 * the same id, so a send that is retried uploads nothing twice.
 */

/** What became of one upload. */
export type UploadOutcome =
  /** Kept: its id goes in the note. */
  | { kind: "kept"; id: string }
  /**
   * Engram won't keep it, and asking again won't change that: the plan
   * doesn't keep files (`plan_required`), file storage is full, or the file
   * itself is refused (its type or size). The note goes without an id.
   * `plan` is true when the refusal is the account's, not the file's: the
   * files after it would be refused the same way.
   */
  | { kind: "refused"; code: string; plan: boolean }
  /** Engram doesn't see the conversation: the send finds out why. */
  | { kind: "no_conversation" };

export interface UploadFile {
  mediaType: string;
  filename?: string | null;
  data: Uint8Array;
}

export type Uploader = (conversationId: string, file: UploadFile) => Promise<UploadOutcome>;

/** Refusals that are the account's: every file after it would get the same. */
const ACCOUNT_REFUSALS = new Set(["plan_required", "attachment_storage_full"]);

/**
 * An uploader for one account. A failure that waiting can fix (the key,
 * a rate limit, a pause, the server or the network) is thrown as an
 * EngramError with the status and body, so the syncer treats it the way it
 * treats the same failure of a send.
 */
export function accountUploader(key: string, server: string, timeoutMs = 120_000): Uploader {
  return async (conversationId, file) => {
    const url = new URL("/api/attachments", server);
    url.searchParams.set("conversation_id", conversationId);
    if (file.filename) url.searchParams.set("filename", file.filename);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": file.mediaType,
        },
        body: new Blob([new Uint8Array(file.data)], { type: file.mediaType }),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (err: unknown) {
      if (controller.signal.aborted) throw new EngramError("File upload timed out", "timeout");
      throw new EngramError(`File upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }

    let body: { id?: unknown; error?: unknown } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      // Not Engram's JSON: a proxy's page. Judged by the status alone.
    }
    const code = typeof body.error === "string" ? body.error : "";

    if (response.ok && typeof body.id === "string") return { kind: "kept", id: body.id };
    if (response.status === 404 && code === "not_found") return { kind: "no_conversation" };
    if (ACCOUNT_REFUSALS.has(code)) return { kind: "refused", code, plan: true };
    // The file itself: empty, too large, a type Engram doesn't keep.
    if ([400, 413, 415, 422].includes(response.status) && code) {
      return { kind: "refused", code, plan: false };
    }
    // Everything else is the syncer's to wait out, as for a send. The
    // status and body go in the message, where its classifier reads them.
    throw new EngramError(
      `File upload failed: ${response.status} ${text.slice(0, 500)}`,
      code || undefined,
      response.status,
    );
  };
}
