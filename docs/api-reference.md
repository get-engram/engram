# API Reference

Engram exposes 8 core memory tools via the Model Context Protocol (MCP). Connections that use an API key also get the vault and subscription tools (`resolve_vault`, `vault_set`, `vault_get`, `vault_list`, `vault_delete`, `manage_subscription`); connections that sign in with OAuth, such as the Claude and ChatGPT connectors, get the 8 core tools only. All tools are accessed through the `/mcp` endpoint using Streamable HTTP transport.

Requests authenticate with an API key (`Authorization: Bearer engram_sk_live_...`) or with the access token from OAuth sign-in.

---

## create_conversation

Create a new conversation to store messages in.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `title` | string | No | Title for the conversation |
| `agent_id` | string | No | Identifier for the agent that owns this conversation |
| `tags` | string[] | No | Tags for filtering and organization |
| `metadata` | object | No | Arbitrary key-value metadata |

### Response

```json
{
  "conversation_id": "conv_V1StGXR8_Z5jdHi6B-myT"
}
```

### Example

```
create_conversation
  title: "Weekly standup — March 23"
  agent_id: "support-bot-v2"
  tags: ["standup", "engineering"]
  metadata: { "team": "platform" }
```

---

## append_messages

Append messages to a conversation. Messages are stored verbatim and automatically chunked and embedded for semantic search.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `conversation_id` | string | Yes | The conversation to append to |
| `messages` | MessageInput[] | Yes | One or more messages to append (min 1) |
| `vault_entries` | VaultEntry[] | No | Encrypted secret entries from client-side vault |

**MessageInput:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `role` | string | Yes | One of: `user`, `assistant`, `system`, `tool` |
| `content` | string | Yes | The message content (stored verbatim, apart from the bounds in step 1 of [What happens on append](#what-happens-on-append)) |
| `tool_call_id` | string | No | ID of the tool call this message responds to |
| `tool_name` | string | No | Name of the tool that was called |
| `metadata` | object | No | Arbitrary key-value metadata |

### Response

```json
{
  "appended": 2,
  "message_ids": [
    "msg_V1StGXR8_Z5jdHi6B-myT",
    "msg_K2RtHYS9_A6keFj7C-nzU"
  ]
}
```

### Example

```
append_messages
  conversation_id: "conv_V1StGXR8_Z5jdHi6B-myT"
  messages:
    - role: "user"
      content: "Can you look up the customer's billing history?"
    - role: "assistant"
      content: "I'll check that now."
    - role: "tool"
      content: '{"invoices": [{"id": "inv_123", "amount": 99.00}]}'
      tool_name: "lookup_billing"
      tool_call_id: "call_abc"
    - role: "assistant"
      content: "They have one invoice for $99.00."
```

### What happens on append

1. Each message body is bounded first: a screenshot or other base64-encoded file is replaced with a short note such as `[image not stored: PNG, 234 KB]`, a body still longer than 100,000 characters is clipped and ends with a visible `…[truncated: …]` marker, and text that matches a known secret pattern is replaced with `[REDACTED]`
2. Messages are inserted into the database with sequential ordering
3. If `vault_entries` are provided, encrypted blobs are stored in the secrets vault
4. New messages are grouped into overlapping chunks (window of 5 messages, stride of 3)
5. Each chunk is embedded using `bge-base-en-v1.5` (768 dimensions)
6. Vectors are upserted to the search index with conversation and organization metadata

---

## search

Search uses keywords and semantic similarity to find passages in saved conversations. Each result contains the original `chunk_text`, clipped to `snippet_chars` characters. Call `get_conversation` with the returned `start_sequence` and `end_sequence` for the full structured messages.

You can ask about English memories in Spanish, Portuguese, French, German, Japanese, Chinese or Korean. When Engram recognizes a question, it searches the original wording and an English translation in parallel. For example, “¿Dónde guardé el contrato?” can find “I saved the agreement in the supplier folder.” The same permissions and filters apply to both searches. Engram keeps the original search if it cannot identify the language or the translation times out. Short names, code and quoted phrases work best in their saved form.

### Parameters

| Name | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `query` | string | Yes | — | Natural language search query |
| `limit` | integer | No | 5 | Max results (1–50) |
| `conversation_id` | string | No | — | Limit search to a specific conversation |
| `tags` | string[] | No | — | Filter by conversation tags |
| `snippet_chars` | integer | No | 1500 | Max characters of `chunk_text` per result (max 5000). Responses over the cap are suffixed with `...[truncated]`. |

### Response

```json
{
  "results": [
    {
      "chunk_id": "chk_V1StGXR8_Z5jdHi6B-myT",
      "conversation_id": "conv_abc123",
      "chunk_text": "[user]: Can you look up the billing?\n[assistant]: I'll check that now.\n...",
      "score": 0.89,
      "match": "strong",
      "start_sequence": 1,
      "end_sequence": 5
    }
  ],
  "total": 1
}
```

`match` indicates whether a passage looks like an answer. A passage can be marked `"weak"` when the relevance model finds it unrelated and neither the keywords nor the title support it. For translated searches, a multilingual model can also compare up to five leading passages against the original question. A clear winner can move up and receive a `"strong"` label. The labels are advisory. A weak result can still contain the answer and is never removed for that label. A search inside one conversation skips these checks. A result can also lack a label if a check fails or times out.

When every result on the page is `"weak"`, the response also carries a top-level `notice` string saying no strong match was found. Treat such a page as "probably nothing saved about this" and read the results before relying on them.

### Example

```
search
  query: "customer billing lookup"
  limit: 5
```

Results are ranked by a blend of meaning (vector similarity), keyword matches, the conversation title and recency. Each result includes the matching chunk text and the full original messages from that section of the conversation.

---

## get_conversation

Retrieve a conversation with its full verbatim messages. Supports pagination for long conversations.

### Parameters

| Name | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `conversation_id` | string | Yes | — | The conversation to retrieve |
| `message_limit` | integer | No | 100 | Max messages to return (1–500) |
| `message_offset` | integer | No | 0 | Offset for pagination |

### Response

```json
{
  "conversation": {
    "id": "conv_V1StGXR8_Z5jdHi6B-myT",
    "title": "Weekly standup — March 23",
    "agent_id": "support-bot-v2",
    "tags": ["standup", "engineering"],
    "metadata": { "team": "platform" },
    "message_count": 42,
    "created_at": "2026-03-23T10:00:00Z",
    "updated_at": "2026-03-23T10:30:00Z"
  },
  "messages": [
    {
      "id": "msg_xyz",
      "role": "user",
      "content": "Let's start with blockers...",
      "sequence": 1,
      "created_at": "2026-03-23T10:00:01Z"
    }
  ]
}
```

### Example

```
get_conversation
  conversation_id: "conv_V1StGXR8_Z5jdHi6B-myT"
  message_limit: 50
  message_offset: 0
```

---

## list_conversations

List conversations with filtering and sorting options.

### Parameters

| Name | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `limit` | integer | No | 20 | Conversations per page (1–100; larger values are capped at 100, not rejected) |
| `offset` | integer | No | 0 | Offset for pagination |
| `agent_id` | string | No | — | Filter by agent ID |
| `tags` | string[] | No | — | Filter by tags |
| `sort` | string | No | `updated_at` | Sort by: `created_at`, `updated_at`, `message_count` |
| `order` | string | No | `desc` | Sort order: `asc` or `desc` |

### Response

```json
{
  "conversations": [
    {
      "id": "conv_V1StGXR8_Z5jdHi6B-myT",
      "title": "Weekly standup — March 23",
      "agent_id": "support-bot-v2",
      "tags": ["standup"],
      "message_count": 42,
      "updated_at": "2026-03-23T10:30:00Z"
    }
  ],
  "total": 1
}
```

`total` is the number of conversations that match the filters across the whole account, not the number in this page. Page with `offset` until `offset + conversations.length` reaches `total`. The REST endpoint also echoes the `limit` and `offset` it applied.

### Example

```
list_conversations
  agent_id: "support-bot-v2"
  tags: ["engineering"]
  sort: "message_count"
  order: "desc"
  limit: 10
```

---

## delete_conversation

Permanently delete a conversation and all its messages, chunks, and vector embeddings.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `conversation_id` | string | Yes | The conversation to delete |

### Response

```json
{
  "deleted": true
}
```

Returns an error if the conversation is not found or doesn't belong to your organization.

---

## memory_status

Show how full the account's memory is: lifetime storage used against the plan's capacity, plus a monthly meter on plans that have one. Read-only.

### Parameters

None.

### Response

```json
{
  "tier": "free",
  "storage": {
    "used": 8240,
    "limit": 10000,
    "remaining": 1760,
    "bar": "[████████░░] 82%"
  },
  "note": "Memory never expires — deleting conversations frees space. More room: upgrade at getengram.app/pricing."
}
```

`storage.limit` is `-1` on plans with unlimited storage, and `remaining` and `bar` are then left out. `monthly` (`used`, `limit`, `remaining`, `bar`) appears only on plans with a monthly limit. A brand-new account may also get an `activation` note. The `bar` strings are meant to be shown to the user as they are.

---

## whoami

Show which Engram account the connection is using: organization name and email, tier, and how the connection authenticates. Read-only. Use it when you're unsure which account memories are being saved to or searched from.

### Parameters

None.

### Response

Plain text, one fact per line:

```text
Organization: Acme <dev@example.com>
Org ID: org_…
Tier: pro
Auth: API key (key_…)
```

A connection that signs in with OAuth shows `Auth: OAuth client (…)` instead. A seat on a team account adds a `Seat:` line, and an account scheduled for deletion adds a warning line.

---

## resolve_vault

Retrieve encrypted vault entries by ID. Returns encrypted blobs — decryption happens client-side with your vault key.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `vault_ids` | string[] | Yes | Vault entry IDs to resolve (1–50) |

### Response

```json
{
  "entries": [
    {
      "id": "vlt_x7KdR4yLRaBcDeFgHiJkLm",
      "encrypted_value": "base64-encoded-ciphertext",
      "iv": "base64-encoded-iv",
      "secret_type": "api_key",
      "conversation_id": "conv_abc123",
      "created_at": "2026-05-25T10:00:00Z"
    }
  ],
  "total": 1
}
```

### Example

```
resolve_vault
  vault_ids: ["vlt_x7KdR4yLRaBcDeFgHiJkLm", "vlt_9PqRsTuVwXyZaBcDeFgHi"]
```

The SDK's `resolveSecrets()` method handles this automatically — you typically don't call this tool directly. See [Secrets Vault](./vault.md) for details.

---

## vault_set

Store a named secret. The value must be encrypted client-side before calling this tool. The server stores the encrypted blob — it never sees plaintext.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `name` | string | Yes | Secret name (e.g. `DATABASE_URL`). Must match `^[A-Za-z_][A-Za-z0-9_.-]*$` |
| `encrypted_value` | string | Yes | Base64-encoded AES-256-GCM ciphertext |
| `iv` | string | Yes | Base64-encoded initialization vector |
| `secret_type` | string | No | Type hint (e.g. `api_key`, `connection_string`). Default: `unknown` |

### Response

```json
{
  "stored": true,
  "name": "DATABASE_URL",
  "secret_type": "connection_string"
}
```

If a secret with the same name exists, it is overwritten.

---

## vault_get

Retrieve a named secret's encrypted blob. Decryption happens client-side with your vault key.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `name` | string | Yes | Secret name to retrieve |

### Response

```json
{
  "name": "DATABASE_URL",
  "encrypted_value": "base64-encoded-ciphertext",
  "iv": "base64-encoded-iv",
  "secret_type": "connection_string",
  "created_at": "2026-05-25T10:00:00Z",
  "updated_at": "2026-05-25T10:00:00Z"
}
```

Returns `{ "error": "Secret \"NAME\" not found" }` if the secret doesn't exist.

---

## vault_list

List all named secrets. Returns names and metadata only — never values or encrypted blobs.

### Parameters

None.

### Response

```json
{
  "secrets": [
    {
      "name": "DATABASE_URL",
      "secret_type": "connection_string",
      "created_at": "2026-05-25T10:00:00Z",
      "updated_at": "2026-05-25T10:00:00Z"
    }
  ],
  "total": 1
}
```

---

## vault_delete

Delete a named secret permanently. This action cannot be undone.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `name` | string | Yes | Secret name to delete |

### Response

```json
{
  "deleted": true,
  "name": "DATABASE_URL"
}
```

Returns `{ "error": "Secret \"NAME\" not found" }` if the secret doesn't exist.

See [Secrets Vault](./vault.md) for the full vault guide including CLI usage and SDK integration.

---

## manage_subscription

View the current plan, or get a link to upgrade or manage it. Available on API-key connections only.

### Parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `action` | string | No | `"status"` (default) shows the current tier and limits. `"upgrade"` returns a Stripe Checkout link. `"portal"` returns a billing-portal link for an existing subscription |
| `plan` | string | No | Plan for `"upgrade"`: `"pro"` (default) or `"team"` |
| `quantity` | integer | No | Team seats, for `"upgrade"` with `"team"`: a whole number from 1 to 999, raised to Team's two-seat minimum. Pro is one seat, so it is ignored there. Any other value is refused as invalid input |

### Response

For `"status"`:

```json
{
  "tier": "free",
  "messages_per_month": -1,
  "seats": 1,
  "webhooks": false,
  "upgrade_available": true,
  "payment_paused_tier": null
}
```

`payment_paused_tier` names the plan when its renewal payment failed. Until the renewal is paid the account reads Free, `upgrade_available` is `false` (the subscription still exists, so checkout would only lead back to it), and a `message` says the card can be updated through `"portal"`. It is `null` otherwise.

`"upgrade"` returns a Stripe Checkout link as `{ "url": "…", "plan": "…", "message": "…" }`. If the account already has an active subscription, it returns a billing-portal link with `"already_subscribed": true` instead. `"portal"` returns `{ "url": "…", "message": "…" }`.

Anyone on the account can check `"status"`, with any key. `"upgrade"` and `"portal"` need the organization owner's key with the `write` permission:

- for a team member they return `{ "error": "forbidden", "message": "Only the organization owner can manage billing." }`;
- for a key without `write` they return `{ "error": "insufficient_scope", "required": "write", "message": "…" }`.

Other errors: `"missing_email"` (upgrading needs an email on the account) and `"no_subscription"` (`"portal"` with nothing to manage).

---

## Error Responses

When a tool encounters an error, it returns:

```json
{
  "error": "Conversation not found"
}
```

Common errors:

| Error | Cause |
|-------|-------|
| `Conversation not found` | Invalid conversation_id or doesn't belong to your organization |
| `401 Unauthorized` | Missing or invalid API key |
| `403 Forbidden` with JSON | Check the error message, key status and permissions |
| `403` with body `error code: 1010` | Cloudflare rejected the request before authentication. See [Troubleshooting](troubleshooting.md#403-with-body-error-code-1010) for a Python connection check. |

---

## REST API

Every memory operation is also available as a plain REST endpoint under `/api/v1` — same behavior, same limits, same API key — for backends, scripts, and anywhere an MCP client isn't practical. Base URL: `https://mcp.getengram.app`.

The REST API is part of the Pro and Team plans. A Free account gets `403 plan_required` from `/api/v1`, with two exceptions: `GET /api/v1/export`, which every plan has, and Free accounts created before December 3, 2026, which keep the access they signed up with. The MCP server, the connected apps and the CLI work on every plan.

All requests require the same `Authorization: Bearer engram_sk_live_...` header. Requests to `/mcp` and `/api/v1` count toward your monthly API usage, shown on the dashboard and in `GET /api/usage`.

| Endpoint | MCP equivalent | Description |
|----------|----------------|-------------|
| `POST /api/v1/conversations` | `create_conversation` | Create a conversation. Body: `{ title?, agent_id?, tags?, metadata? }` → `201 { conversation_id }` |
| `GET /api/v1/conversations` | `list_conversations` | List conversations. Query: `limit`, `offset`, `agent_id`, `tags` (comma-separated), `sort`, `order` → `200 { conversations[], total, limit, offset }`. `total` counts every conversation matching the filters, not just the page |
| `GET /api/v1/conversations/:id` | `get_conversation` | Fetch a conversation with messages. Query: `message_limit`, `message_offset` |
| `DELETE /api/v1/conversations/:id` | `delete_conversation` | Delete a conversation, its messages, and embeddings |
| `POST /api/v1/messages` | `append_messages` | Store messages. Body: `{ conversation_id?, messages: [{ role, content, ... }] }` — omit `conversation_id` to use the default memory |
| `PATCH /api/v1/conversations/:id/messages/:messageId` | — (REST only) | Update a message's content. Body: `{ content }` → `200 { updated, message }`. The edit is bounded and redacted exactly like append (step 1 of [What happens on append](#what-happens-on-append)), and the affected slice of the search index is rebuilt so recall matches the stored text. **The superseded body is kept** — see the revisions endpoint below. Requires the `write` scope. |
| `GET /api/v1/conversations/:id/messages/:messageId/revisions` | — (REST only) | Full edit history for one message → `200 { message_id, conversation_id, current, revisions[], total }`, oldest revision first. Every body a message has ever had is retained; nothing is pruned. Honours the org's "share full message bodies" privacy setting — with it off, revision metadata is returned without text. Requires the `read` scope. |
| `GET /api/v1/search` | `search` | Hybrid search. Query: `q` (required), `limit`, `conversation_id`, `tags`, `project` |
| `GET /api/v1/export` | — (REST only) | Everything the key can see as JSON, one page per request (GDPR Art. 20 portability). Query: `limit` (messages per page, 1–400, default 400), `cursor` (the previous page's `next_cursor`). Not metered as API usage. Requires the `read` scope. See [Export](#export) |

### Example

```bash
# Store a memory
curl -X POST https://mcp.getengram.app/api/v1/messages \
  -H "Authorization: Bearer engram_sk_live_..." \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"We chose Postgres over DynamoDB for the billing service."}]}'

# Search it later
curl "https://mcp.getengram.app/api/v1/search?q=billing+database+choice" \
  -H "Authorization: Bearer engram_sk_live_..."
```

REST error responses use conventional status codes: `400` invalid body/query, `401` bad key, `403` missing scope, `402` storage or plan limit, `404` not found, `429` a monthly budget (`message_limit_exceeded`, `indexing_quota_exceeded`, `search_quota_exceeded` — see [limits](limits.md#monthly-cost-budgets)) or the per-minute rate limit.

### Export

`GET /api/v1/export` returns everything the key can see — every conversation with its tags, metadata and verbatim messages — as JSON, one page per request. `GET /api/export` is the same endpoint at its original path. It is owner tooling: a connected OAuth app gets `403`, and a Team seat key exports only the conversations that seat can see. It requires the `read` scope, like `GET /api/v1/conversations/:id`; a key without it gets `403 insufficient_scope`.

| Query | Meaning |
|-------|---------|
| `limit` | Messages per page, 1–400. Default 400 |
| `cursor` | Where to continue: the `next_cursor` of the previous page, passed back as-is. Omit it for the first page |

```json
{
  "export_version": "1.1",
  "exported_at": "2026-11-03T20:00:00.000Z",
  "organization": { "id": "org_...", "name": "...", "email": "...", "tier": "pro", "created_at": "..." },
  "total_conversations": 648,
  "page": { "cursor": null, "limit": 400 },
  "next_cursor": "conv_abc:400",
  "conversations": [
    {
      "id": "conv_abc",
      "title": "...",
      "agent_id": "claude-code",
      "tags": [],
      "metadata": {},
      "message_count": 1200,
      "created_at": "...",
      "updated_at": "...",
      "message_offset": 0,
      "messages": [
        { "role": "user", "content": "...", "sequence": 1, "created_at": "..." }
      ]
    }
  ]
}
```

Keep requesting with `cursor=<next_cursor>` until `next_cursor` is `null`, and concatenate the `conversations` arrays. A conversation with more messages than fit in one page continues on the next page under the same `id`: `message_offset` is the position of the slice's first message, so append its `messages` to the earlier slice. Conversations arrive in `id` order, which is stable while you page — one created or deleted mid-export cannot shift the rest.

```bash
cursor=""
while :; do
  page=$(curl -s "https://mcp.getengram.app/api/v1/export?limit=400&cursor=$cursor" \
    -H "Authorization: Bearer engram_sk_live_...")
  echo "$page" >> engram-export.pages.jsonl
  cursor=$(echo "$page" | jq -r '.next_cursor // empty')
  [ -z "$cursor" ] && break
done
```

Every page is recorded as a `data.export` audit event. The dashboard's export download (`https://getengram.app/api/export`) walks the pages for you and streams one merged file; it accepts the same `Authorization: Bearer` header, or the signed-in session.

Why pages: a Worker request has about a minute and ~1000 subrequests, and an account can hold tens of thousands of conversations with hundreds of thousands of messages in one of them. The 1.0 export tried to return all of it in one response and was cancelled by the platform for anything but a small account.
