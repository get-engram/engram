# Secrets Vault

Engram's Secrets Vault provides two layers of secret protection:

1. **Automatic detection** — Secrets in conversation messages are detected, encrypted client-side, and replaced with vault tokens before transmission
2. **Named secrets manager** — Explicitly store and retrieve secrets by name, like GitHub Secrets or HashiCorp Vault

All secrets are encrypted **client-side** with AES-256-GCM before they ever leave your machine. Engram's server never sees plaintext.

## Why it matters

AI agents handle sensitive data constantly: API keys, database credentials, tokens, PII. Without protection, these end up stored in plain text in conversation history — searchable, readable, and one breach away from exposure.

Engram's vault solves this with **zero-knowledge encryption**: your secrets are encrypted with a key only you hold. The server stores opaque blobs. Even if the database were compromised, secrets remain encrypted.

## How it works

```
Your machine                              Engram server
─────────────                             ─────────────
Message: "Deploy with                     Receives:
  sk-ant-abc123... key"                     "Deploy with [VAULT:vlt_x7Kd...] key"
        │                                          │
        ▼                                          ▼
  1. Detect secrets                         Stores vault token
     (sk-ant-abc123...)                     + encrypted blob
  2. Encrypt with YOUR key                  (cannot decrypt)
     (AES-256-GCM)
  3. Replace with token
     [VAULT:vlt_x7Kd...]
  4. Send to Engram
```

On retrieval, the SDK fetches the encrypted blobs and decrypts them locally with your key.

## Quick start

### 1. Generate a vault key

```bash
# Generate and save to ~/.engram/vault-key
engram vault keygen --save

# Or generate and manage yourself
engram vault keygen
```

The key is a base64-encoded 32-byte AES-256 key. **Store it securely. If you lose it, vaulted secrets cannot be recovered.**

### 2. Configure the SDK

```typescript
import { Engram } from '@getengram/sdk'

const engram = new Engram({
  apiKey: process.env.ENGRAM_API_KEY!,
  vault: {
    encryptionKey: process.env.ENGRAM_VAULT_KEY!,
  },
})
```

### 3. Use normally — secrets are protected automatically

```typescript
// Secrets in message content are auto-detected and encrypted
await engram.store({
  conversationId: 'conv_abc',
  messages: [
    {
      role: 'user',
      content: 'Connect to postgres://admin:s3cret@db.example.com/prod',
    },
  ],
})
// Server receives: "Connect to [VAULT:vlt_x7Kd...]"
// The connection string is encrypted client-side
```

### 4. Decrypt on retrieval

```typescript
const { conversation, messages } = await engram.getConversation('conv_abc')

// Messages contain vault tokens: [VAULT:vlt_x7Kd...]
// Decrypt them back to plaintext:
const decrypted = await engram.resolveSecrets(messages)
// → "Connect to postgres://admin:s3cret@db.example.com/prod"
```

## Named secrets manager

Store, retrieve, and manage secrets by name — like GitHub Secrets or HashiCorp Vault, but with client-side encryption. Designed for AI agents that need access to credentials without exposing them.

### CLI usage (recommended)

For a harness with shell access, configure the CLI with a write-capable Engram API key via `ENGRAM_API_KEY` or CLI login. Supply the vault's encryption key via `ENGRAM_VAULT_KEY` or `~/.engram/vault-key`. For a new vault, use `engram vault keygen --save`. Then use an environment variable injected into the harness or a secret provided on standard input.

```bash
# Pass the environment variable's name. The CLI reads its value locally.
engram vault set DATABASE_URL --from-env APP_DATABASE_URL --json
# {"stored":true,"name":"DATABASE_URL"}

# Preserve multiline UTF-8 text, including any trailing newline
engram vault set SIGNING_KEY --stdin --json < /run/secrets/signing-key

# Retrieve a secret, decrypt it locally, and pipe it to a consumer
engram vault get DATABASE_URL | pbcopy

# List all secrets (names only — never values)
engram vault list
# NAME            TYPE                 UPDATED
# DATABASE_URL    connection_string    2026-05-25
# SIGNING_KEY     private_key          2026-05-25
#
# 2 secret(s)

# Delete a secret permanently
engram vault delete DATABASE_URL
```

Saving under an existing name replaces its value. Harnesses can check the exit status and use the JSON receipt to confirm a write without retrieving the secret.

### SDK usage

```typescript
const engram = new Engram({
  apiKey: process.env.ENGRAM_API_KEY!,
  vault: { encryptionKey: process.env.ENGRAM_VAULT_KEY! },
})

// Store
await engram.vault.set('DATABASE_URL', 'postgres://admin:s3cret@db.example.com/prod')

// Retrieve (decrypted locally)
const url = await engram.vault.get('DATABASE_URL')
// → "postgres://admin:s3cret@db.example.com/prod"

// List (names and metadata only, never values)
const secrets = await engram.vault.list()
// → [{ name: 'DATABASE_URL', secretType: 'connection_string', ... }]

// Delete
await engram.vault.delete('DATABASE_URL')
```

### Using with Claude Code as a secrets manager

To save a credential supplied through the environment, pass the variable name to the local CLI.

```bash
engram vault set OPENAI_KEY --from-env OPENAI_API_KEY --json
```

Then in your `CLAUDE.md`:

```markdown
## Secrets

Project secrets are stored in Engram's vault. When you need a credential:

1. Run `engram vault list` to see available secrets
2. Run `engram vault get SECRET_NAME` to retrieve a specific secret
3. NEVER hardcode secrets in code — always use the vault
4. NEVER store retrieved secrets in files — use them ephemerally

The vault decrypts secrets locally with ENGRAM_VAULT_KEY.
Secrets are never sent to or stored on remote servers in plaintext.
```

Claude Code will then use `engram vault get` to retrieve secrets on demand, keeping them out of the codebase.

A note on "out of the conversation history": the value *is* printed into the session when the agent runs `engram vault get`, because that is what the command is for. If the capture daemon (`engram start`) is running, it withholds the output of `engram vault get` and `engram vault keygen` from capture, and — when a vault key is configured — replaces any exact occurrence of a named secret elsewhere in the transcript with `[VAULT:name]` before anything is queued. That is what keeps the value out of your memory. Pattern-based redaction on the server would not: a password or a PIN has no shape to match.

The daemon removes only the secrets it has read, so save a secret to the vault before you paste it into a session: what was sent before you saved it stays as it was sent. A daemon reads the vault when it starts. Every 10 minutes after that it lists the vault, which says when each secret was last saved, and reads the secrets again only when that list has changed, and at least every 6 hours: each read of a secret is an entry in your audit log, so an unchanged vault isn't read secret by secret every 10 minutes. After `engram vault set` or `engram vault delete` on the same machine, it also reads the vault again before it sends anything more. A secret saved anywhere else (another machine, the SDK) reaches it at its next 10-minute read; to have it removed sooner, run `engram stop`, then `engram start`.

### MCP tools for agents

MCP clients authenticated with an Engram API key can manage encrypted blobs directly. Clients must encrypt values locally before calling `vault_set`. OAuth memory connectors omit vault tools. A shell-enabled harness using an OAuth memory connector can still run the CLI with its own Engram API key.

| Tool | Description |
|------|-------------|
| `vault_set` | Store a named secret (encrypted blob) |
| `vault_get` | Retrieve a named secret (encrypted blob — decrypted by SDK) |
| `vault_list` | List secret names and metadata (never values) |
| `vault_delete` | Delete a named secret permanently |

### Secret naming conventions

Follow environment variable naming conventions:

```
DATABASE_URL          # connection strings
OPENAI_KEY            # API keys
STRIPE_SECRET_KEY     # provider-specific keys
JWT_SIGNING_SECRET    # application secrets
AWS_ACCESS_KEY_ID     # cloud credentials
```

Names must match `^[A-Za-z_][A-Za-z0-9_.-]*$` (letters, numbers, underscores, dots, hyphens; must start with letter or underscore).

---

## Automatic secret detection in conversations

The vault also auto-detects and encrypts secrets found in conversation messages. This protects against accidental leakage — even if a user pastes a secret into a conversation, it's encrypted before transmission.

## CLI — key management

### Generate a key

```bash
# Print key to stdout
engram vault keygen

# Save to ~/.engram/vault-key (permissions 600)
engram vault keygen --save
```

Both print the key's fingerprint. With `--save` the key itself is shown nowhere: it is only in the file.

### Check vault status

```bash
engram vault status
# Vault: configured (key at ~/.engram/vault-key)
# Key fingerprint: 5e0f13c9
```

The fingerprint tells keys apart without showing any of one: it is the first 8 hex characters of the SHA-256 of the key's 32 bytes. Each machine with the same key shows the same fingerprint, so you can check that two machines, or your shell and `~/.engram/vault-key`, hold one key. You can work it out without the CLI:

```bash
base64 -d < ~/.engram/vault-key | shasum -a 256 | cut -c1-8
```

(`sha256sum` in place of `shasum -a 256` on Linux.)

### Environment variable

```bash
export ENGRAM_VAULT_KEY="your-base64-key-here"
```

The CLI and SDK check `ENGRAM_VAULT_KEY` first, then fall back to `~/.engram/vault-key`.

The capture daemon that `engram install` starts at login may not get your shell's variables (launchd never passes them on macOS), so it reads `~/.engram/vault-key`. To save the key you set in `ENGRAM_VAULT_KEY` there, readable only by you:

```bash
engram vault save-key
```

`engram install`, `engram status` and `engram vault status` warn when the file doesn't hold the key in `ENGRAM_VAULT_KEY`. Until it does, a daemon started at login doesn't remove your vault's secrets from what it captures.

A daemon already running reads `~/.engram/vault-key` again before each send, and every 10 minutes, so a key saved there, or a new one in its place, is used without a restart: what it has captured waits until the vault has been read with that key, then goes out with your vault's secrets removed. A daemon started with `ENGRAM_VAULT_KEY` set goes on using that key. If the file can't be read (a folder in its place, say), the daemon holds what it captures until it can; nothing is lost. That includes a file another user owns, as an earlier CLI run with `sudo` could leave it (this one won't run with `sudo`): `engram status` says so, and how to make it yours. If you delete the file, the daemon goes on with the key it read until it restarts, and `engram status` warns that it will start without one.

#### A daemon with no key

A daemon with no vault key can't remove your vault's secrets from what it captures: only the built-in patterns are removed. So when it has no key, it checks whether your account's vault holds any secrets: when it starts, when it signs in to another account, and after `engram vault set` or `engram vault delete` on this machine, at its next send or within 10 minutes. Listing them needs no key. It keeps only how many there are: no secret's name goes in its log or its status. If there are some, the daemon's log and `engram status` say so, and `engram vault set` says so when you save one. That happens when they were saved on another machine, or from a shell whose `ENGRAM_VAULT_KEY` the daemon never got. To fix it, put the key in `~/.engram/vault-key`, or run `engram vault save-key` from a shell where `ENGRAM_VAULT_KEY` holds it. The daemon reads it before its next send, with no restart.

The daemon doesn't hold what it captures meanwhile: that would stop capture on every machine that has your account but not the key. If you no longer have the key, no other decrypts those secrets. Make a new one with `engram vault keygen --save --force`, then save each secret again with it, or delete it: until then, the daemon holds what it captures (below).

#### A key that doesn't match your vault

Each secret decrypts only with the key it was saved with. If the daemon's key decrypts none of your vault's secrets (they were saved with a key you replaced, or on another machine), it can't remove them from what it captures, so it holds what it captures instead of sending it with them in it. Nothing is lost. `engram status`, the daemon's log and a desktop notification say so. To send what it holds, do one of these:

- Put the key they were saved with back in `~/.engram/vault-key` (or in `ENGRAM_VAULT_KEY`, then `engram stop` and `engram start`).
- Save each again with this key: `engram vault set <NAME>`.
- Delete each you no longer use: `engram vault delete <NAME>`. One you still use, save again instead: once it is deleted, the daemon no longer removes it from what it captures.

The daemon checks the vault again within 5 minutes, or within seconds of `engram vault set` or `engram vault delete` on this machine, and sends what it held once none is left that it can't remove. If you save them again one at a time, it holds until the last: before then, what it holds would go out with the others in it. Restarting the daemon doesn't send it either. Only a daemon started with no vault key at all sends it, as it sends everything without a key, with only the built-in patterns removed.

If only some of them don't decrypt, and the daemon wasn't holding for them already, it keeps sending, and `engram status` says how many it can't remove. The fix is the same, except for putting the old key back: the others don't decrypt with it. `engram vault list --check` shows which secrets don't decrypt with your key, without showing any value.

`engram vault keygen --save`, with no key saved, checks the vault first: if it already holds secrets, they were saved with another key, so it doesn't make a new one unless you add `--force`.

### Automatic protection with CLI

When a vault key is configured, `engram store` automatically encrypts detected secrets:

```bash
# Secrets in the message are encrypted before sending
engram store -c conv_abc "Deploy key: sk-ant-api-abc123xyz..."
# Server receives: "Deploy key: [VAULT:vlt_...]"
```

## What gets detected

The vault detects and encrypts these secret types:

| Type | Examples |
|------|----------|
| **API keys** | OpenAI (`sk-...`), Anthropic (`sk-ant-...`), AWS (`AKIA...`), GitHub (`ghp_...`), Stripe (`sk_live_...`), Slack (`xoxb-...`), SendGrid (`SG....`), Twilio (`SK...`), npm (`npm_...`) |
| **Private keys** | PEM-encoded RSA, EC, DSA, OpenSSH private keys |
| **JWTs** | `eyJ...` tokens with header.payload.signature |
| **Connection strings** | `postgres://`, `mysql://`, `redis://`, `mongodb://`, `amqp://` |
| **Secret assignments** | `password=`, `secret=`, `api_key=`, `token=`, `client_secret=` patterns |
| **SSNs** | `123-45-6789` format |
| **Credit cards** | 13–19 digit card numbers |
| **Emails** | `user@example.com` |
| **Phone numbers** | US format with optional country code |
| **High-entropy tokens** | Hex strings (32+ chars), base64 strings (40+ chars) |

Detection runs from most specific to most generic, with deduplication to prevent overlapping matches.

## Architecture

### Encryption

- **Algorithm:** AES-256-GCM (authenticated encryption)
- **Key:** 32-byte key, base64-encoded (you generate and hold this)
- **IV:** Random 12-byte initialization vector per secret (stored alongside ciphertext)
- **Runtime:** Web Crypto API — works in Node.js 18+, browsers, and Cloudflare Workers

### Zero-knowledge server

The server stores:
- `id` — vault entry identifier (`vlt_...`)
- `encrypted_value` — base64-encoded ciphertext
- `iv` — base64-encoded initialization vector
- `secret_type` — what type of secret was detected (for analytics, not the value)
- `conversation_id` — which conversation owns this entry
- `organization_id` — tenant isolation

The server **never** stores or sees:
- The plaintext secret
- Your encryption key
- Any way to decrypt the data

### Data flow

**Write path (store):**

```
SDK detectSecrets(content)
  → For each secret:
      Generate vlt_ ID
      Encrypt with AES-256-GCM + random IV
      Replace in content with [VAULT:vlt_xxx]
  → Send to server:
      Modified content (with tokens)
      Encrypted vault entries (opaque blobs)
  → Server stores both
```

**Read path (resolve):**

```
SDK receives message with [VAULT:vlt_xxx] tokens
  → Extract vault IDs from content
  → Call resolve_vault tool to get encrypted blobs
  → Decrypt each blob locally with your key
  → Replace tokens with plaintext
  → Return decrypted content
```

## MCP tools

### append_messages (updated)

The `append_messages` tool now accepts an optional `vault_entries` parameter:

```json
{
  "conversation_id": "conv_abc",
  "messages": [
    {
      "role": "user",
      "content": "Use [VAULT:vlt_x7Kd...] for auth"
    }
  ],
  "vault_entries": [
    {
      "id": "vlt_x7Kd...",
      "encrypted_value": "base64-ciphertext",
      "iv": "base64-iv",
      "secret_type": "api_key"
    }
  ]
}
```

The SDK handles this automatically when vault is configured.

### resolve_vault

Retrieve encrypted vault entries by ID. Returns encrypted blobs — decryption happens client-side.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `vault_ids` | string[] | Yes | Vault entry IDs (max 50) |

**Response:**

```json
{
  "entries": [
    {
      "id": "vlt_x7Kd...",
      "encrypted_value": "base64-ciphertext",
      "iv": "base64-iv",
      "secret_type": "api_key",
      "conversation_id": "conv_abc",
      "created_at": "2026-05-25T10:00:00Z"
    }
  ],
  "total": 1
}
```

All vault access is audit-logged.

## Key management

### Generating keys

```bash
# CLI
engram vault keygen --save

# SDK
import { generateVaultKey } from '@getengram/sdk'
const key = await generateVaultKey()
```

### Storing keys

| Method | Best for |
|--------|----------|
| `~/.engram/vault-key` | Local development, single machine |
| `ENGRAM_VAULT_KEY` env var | CI/CD, containers, cloud deployments |
| Secrets manager (AWS SSM, 1Password, etc.) | Production, team environments |

### Key rotation

Currently, key rotation requires re-encrypting existing vault entries. A built-in rotation command is planned for a future release. Until then, a secret saved with the old key doesn't decrypt with the new one: save each again with the new key, or delete each you no longer use. See [A key that doesn't match your vault](#a-key-that-doesnt-match-your-vault).

### Recovery

**There is no recovery mechanism.** Engram never has your key. If you lose the key, all vaulted secrets in your conversations are permanently unrecoverable. The conversation content still contains `[VAULT:vlt_...]` tokens, but they cannot be decrypted.

Back up your vault key in a secure location.

## Integration examples

### Claude Code

In your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "engram": {
      "type": "http",
      "url": "https://mcp.getengram.app/mcp",
      "headers": {
        "Authorization": "Bearer engram_sk_live_your_key"
      }
    }
  }
}
```

In your `CLAUDE.md`:

```markdown
## Engram Memory

Use the HTTP MCP connection for memory. For credentials, use the local CLI
with the configured vault key. For example, if the harness supplies the value
in APP_DATABASE_URL, run `engram vault set DATABASE_URL --from-env APP_DATABASE_URL --json`.
Refer to the credential by its vault name in conversation memory.
```

### Custom agent with SDK

```typescript
import { Engram } from '@getengram/sdk'

const engram = new Engram({
  apiKey: process.env.ENGRAM_API_KEY!,
  vault: { encryptionKey: process.env.ENGRAM_VAULT_KEY! },
})

// Agent stores conversation — secrets auto-encrypted
await engram.store({
  conversationId,
  messages: agentMessages,
})

// Agent retrieves conversation — decrypt secrets
const { messages } = await engram.getConversation(conversationId)
const decrypted = await engram.resolveSecrets(messages)
```

## FAQ

**Q: What happens if I don't configure a vault key?**
Messages are stored as-is, with no secret detection or encryption. The server-side redaction fallback will mask obvious patterns, but client-side encryption is strongly recommended.

**Q: Does vault encryption slow things down?**
Negligibly. AES-256-GCM via Web Crypto is hardware-accelerated on modern systems. Encrypting a typical message adds < 1ms.

**Q: Can I use different vault keys for different conversations?**
Not with a single SDK instance. You'd need to create separate `Engram` clients with different vault configs.

**Q: Are vault entries deleted when I delete a conversation?**
Yes. Vault entries have a foreign key to conversations with `ON DELETE CASCADE`.

**Q: What about secrets in search results?**
Search results return chunk text which may contain `[VAULT:vlt_...]` tokens. Use `resolveSecrets()` to decrypt them.
