import { HTTPException } from "hono/http-exception";

/**
 * The answer to a save that has to wait: a 503 with the code
 * `writes_paused`.
 *
 * An HTTPException, so both layers answer with this body instead of masking
 * it: a bare Error reaches app.onError as a generic 500 on the REST path, and
 * the tool guard (engram#513) hides it as an internal failure on the MCP
 * path, which passes the JSON body through (engram#592). The CLI daemon reads
 * `writes_paused` as a pause (engram#596): the rows stay queued, and it holds
 * every send for a jittered wait that doubles each time it meets the pause
 * again (5 s up to 5 min), starting over once a send goes through.
 * Retry-After never reaches it, since the MCP path carries only the body; the
 * header is for clients calling the REST API.
 */
export function writesPaused(message: string): HTTPException {
  return new HTTPException(503, {
    message,
    res: new Response(JSON.stringify({ error: "writes_paused", message }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": "60" },
    }),
  });
}

/** For a save D1 refused because the database has no room left (isDatabaseFull). */
export function databaseFull(): HTTPException {
  return writesPaused(
    "Engram can't take new saves right now. Nothing already saved is affected. " +
      "This one was not saved: try again later, or let your client retry automatically.",
  );
}
