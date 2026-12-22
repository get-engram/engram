# Troubleshooting

## Connection Issues

### "401 Unauthorized"

Your API key is missing, malformed, or not found.

- Check that the `Authorization` header is set: `Bearer engram_sk_live_...`
- Verify the key prefix is `engram_sk_live_` (not `engram_sk_test_` or something else)
- Ensure the key hasn't been revoked
- Keys are case-sensitive — copy the full key exactly as shown at creation

### "403 Forbidden"

If Engram returns a JSON error, check the message and your key's permissions.

- Check if the key has an expiration date that has passed
- Check if the key was revoked by an admin

### 403 with body `error code: 1010`

Cloudflare rejected the request before Engram could check your API key.
Browser Integrity Check can flag Python's default `Python-urllib/3.x`
user agent. If you see 1010, identify your app on every request, including
MCP initialization.

```python
req = urllib.request.Request(url, headers={
    "Authorization": f"Bearer {key}",
    "User-Agent": "my-agent/1.0",
})
```

For a complete example, see the [Raspberry Pi connection check](https://getengram.app/docs/guides/custom-agents#raspberry-pi-connection-check).

To test the default Python client without an API key, run this from the
repository root with Python 3.9 or newer.

```sh
python3 apps/mcp-server/scripts/check-urllib.py
```

The check contacts `mcp.getengram.app` without reading or writing memories.
Expect `GET /health` to return 200 and `POST /mcp` to return 401 with Engram's
authentication challenge. If either returns 1010, report the failing route,
the time and your Python version to [support](https://getengram.app/support).
Keep your key private.

### "Conversation not found"

The conversation ID doesn't exist or belongs to a different organization.

- Verify the `conv_` prefixed ID is correct
- Each API key is scoped to one organization — you can't access conversations from a different org

### Connection timeout / refused

If using a self-hosted instance:

- Verify the Worker is deployed: `wrangler deployments list`
- Check the Worker URL is correct (e.g., `https://engram-mcp-server.your-subdomain.workers.dev/mcp`)
- For local dev, ensure `wrangler dev` is running on the expected port (default: 8787)
- Check the `/health` endpoint returns 200

## Search Issues

### Search returns no results

- Messages need to be appended via `append_messages` to be indexed. Messages aren't searchable until they've been chunked and embedded.
- If you just appended messages, there may be a brief delay for Vectorize indexing (typically <1 second).
- Check that you're searching within the correct organization (API key scope).
- If filtering by `conversation_id` or `tags`, verify those filters match existing data.

### Search results seem irrelevant

- Semantic search works on meaning, not keywords. "authentication error" will match "login failed" even though they share no words.
- Try a full question. If your saved text is in English, you can also ask in Spanish, Portuguese, French, German, Japanese, Chinese or Korean. For names and technical identifiers, use the original spelling.
- Use more specific queries for better results.
- Reduce the `limit` to get only the highest-confidence matches.

### Search doesn't find recent messages

Messages are chunked in windows of 5. If you've appended fewer than 5 messages to a conversation, they'll still be chunked and searchable, but short conversations may produce lower-confidence matches.

## Data Issues

### Messages appear out of order

Messages are ordered by `sequence` number, not by timestamp. If messages appear out of order, check the sequence values in the response.

Sequence numbers are assigned automatically based on the order messages appear in the `messages` array of `append_messages`. They're always sequential within a conversation.

### Tags or metadata not showing up

Tags and metadata are stored as JSON strings in D1. When retrieved via `get_conversation` or `list_conversations`, they're parsed back into arrays/objects. If tags appear as a string like `"[\"tag1\"]"`, there may be a double-encoding issue.

### A message reads "[Message content unavailable …]"

The conversation is intact, but the stored copy of that one message is
missing, so the API serves a placeholder for it instead of failing the whole
conversation. Nothing else in the conversation is affected, and it can still
be exported and deleted.

It can usually be restored: the search index keeps a verbatim copy of indexed
text, and support can rebuild the message from it. Email hello@getengram.app
with the conversation id (and the message id from the placeholder, if you
have it).

### Can't delete a conversation

`delete_conversation` cascades: it removes the conversation, all its messages, all chunks, and all vectors from the search index. If it returns "Conversation not found", verify the ID and that it belongs to your organization.

## Self-Hosting Issues

### Migrations fail

```bash
# Check migration status
wrangler d1 migrations list engram-db --local

# Re-apply migrations
wrangler d1 migrations apply engram-db --local
```

### Vectorize index not found

Create it manually:

```bash
wrangler vectorize create engram-vectors --dimensions=768 --metric=cosine
```

Ensure the index name in `wrangler.toml` matches:

```toml
[[vectorize]]
binding = "VECTORIZE"
index_name = "engram-vectors"
```

### Workers AI errors

The `@cf/baai/bge-base-en-v1.5` model is free and available on all Cloudflare accounts. If you get errors:

- Ensure `[ai]` binding is configured in `wrangler.toml`
- Check Cloudflare dashboard for any account-level restrictions
- For local development, Workers AI requires an internet connection (it calls Cloudflare's edge)

### Build errors

```bash
# Clean install
rm -rf node_modules
pnpm install

# Build all packages
pnpm build

# Check types
pnpm typecheck
```

The build order matters: `@getengram/shared` must build before `@getengram/db`, which must build before `@getengram/mcp-server`. Turborepo handles this automatically with `pnpm build`.
