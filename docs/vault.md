# Engram Vault for developers

Use a saved credential by name when running a trusted program. With CLI 0.8.0 or later, the command a coding agent sees can be as short as this.

```bash
engram vault run DATABASE_URL -- npm test
```

The CLI fetches the encrypted entry, decrypts it locally and starts the test process with `DATABASE_URL` in its environment. Engram leaves the value out of the command line and writes no environment file. **The test code can still print, save or transmit the value.** Review the command, scripts and dependencies before granting access.

See the [setup guide](https://getengram.app/docs/vault) for a walkthrough or the [CLI reference](./cli.md#engram-vault-run) for command syntax.

## Quick start

Use a POSIX shell with Node.js installed. For Vault alone, set `ENGRAM_NO_AUTOCAPTURE=1` before signing in and keep it set for the rest of the session. This prevents automatic capture startup in that shell. A daemon already running keeps running.

```bash
npm install -g @getengram/cli
export ENGRAM_NO_AUTOCAPTURE=1
engram login  # Or engram signup for a new account
engram vault status
```

For a **new** Vault, generate the local key once. Back up `~/.engram/vault-key` securely. If you already have a Vault, use the key from the original machine. Engram can't recover a lost encryption key.

```bash
engram vault keygen --save
```

Try a disposable value first. Check that `ENGRAM_DEMO` is unused with `engram vault list`. Saving to an existing name replaces the value for your organization.

```bash
printf '%s' 'demo-only' | engram vault set ENGRAM_DEMO --stdin --json
# {"stored":true,"name":"ENGRAM_DEMO"}

engram vault run ENGRAM_DEMO -- node -e 'if (!process.env.ENGRAM_DEMO) process.exit(1); console.log("Secret available")'
# Secret available
```

Remove the sample with `engram vault delete ENGRAM_DEMO`. To check which entries decrypt without displaying values, run `engram vault list --check`. It reads each entry. For a metadata-only request, omit `--check`.

## Named secrets manager

### Save from a local source

Inject `APP_DATABASE_URL` through your environment or mount a secret file. The CLI uses your Engram API key to authenticate and a separate 32-byte Vault key to encrypt values. Scripts can check the exit code and JSON receipt without retrieving the secret.

```bash
engram vault set DATABASE_URL --from-env APP_DATABASE_URL --json
engram vault set staging.token --stdin --json < /run/secrets/staging-token
```

- Pass the **variable name** to `--from-env`. A shell expression like `"$APP_DATABASE_URL"` would put the value in the argument list.
- `--stdin` preserves UTF-8 text including surrounding spaces and trailing newlines. Piping without `--stdin` trims whitespace. The CLI accepts nonempty values up to 49,136 UTF-8 bytes.
- Use names up to 255 characters matching `^[A-Za-z_][A-Za-z0-9_.-]*$`. Names and metadata are visible to the server, so keep them free of sensitive data.

### Pass credentials to a program

```bash
engram vault run --check --json DATABASE_URL API_TOKEN=staging.token
engram vault run DATABASE_URL API_TOKEN=staging.token -- npm test
```

With `--check --json`, success writes `{"verified":true,"count":2}` for these two bindings. On failure, stdout stays empty and the CLI exits nonzero. Use the exit status to decide whether to continue.

To verify setup first, run `engram vault run --check DATABASE_URL API_TOKEN=staging.token`. It looks up and decrypts the requested secrets, prints only the binding count on success and exits nonzero on failure. It never starts a command or tests whether the external service accepts the credentials.

Here `DATABASE_URL` maps to itself and `API_TOKEN` gets the value of `staging.token`. Use `ENV_NAME=vault.name` when a saved name contains dots or hyphens. Both sides are names. The executable and its arguments follow `--`.

Choose ordinary credential variable names. Targets must match `^[A-Za-z_][A-Za-z0-9_]*$` and be unique even when ignoring case. The CLI and SDK reject reserved targets including `ENGRAM_API_KEY`, `ENGRAM_VAULT_KEY`, `PATH`, `NODE_OPTIONS`, `LD_PRELOAD` and names beginning with `DYLD_`. An empty value or a value containing a NUL character can't be passed this way.

The runner reads only the requested Vault entries. If one is missing or can't be decrypted, the program won't start. The child inherits the rest of your environment except `ENGRAM_API_KEY` and `ENGRAM_VAULT_KEY`. For instance, if you left `APP_DATABASE_URL` exported after the earlier example, your program could read it too. Supply only the environment your job needs.

The runner leaves the parent environment unchanged and passes the child's output through without filtering. Child processes run with your local permissions, including access to files your account can read. A shell-enabled agent with unrestricted command access can read secrets directly.

### Instructions for a coding agent

In your project's `AGENTS.md` or `CLAUDE.md`, name the approved command and the minimum set of credentials. For example, a project might use this instruction.

```markdown
Run the reviewed integration suite with `engram vault run DATABASE_URL -- npm test`.
If the credential is missing, ask me to configure DATABASE_URL locally.
Keep values out of chat, logs, files and saved memory. Do not run
`engram vault get`, dump the environment or read the Vault key.
```

`engram vault get` decrypts and **prints** a value, even with `--json`. Use it only when you explicitly need the plaintext in a trusted context. These instructions guide the agent's behavior. Enforce access to commands, files and credentials in your execution environment.

ChatGPT and other OAuth memory connectors have no Vault tools. A coding agent with shell access can use a separately authenticated local CLI. Never put credentials into chat or save them as ordinary conversation memory.

## SDK usage

Install `@getengram/sdk` 0.3.0 or later. Supply the encryption key **explicitly** to the constructor. The SDK doesn't discover the CLI's key file or environment variables on its own. In this example a secrets manager supplies both keys and an application credential to the process.

```typescript
import { Engram } from '@getengram/sdk'

const { ENGRAM_API_KEY, ENGRAM_VAULT_KEY, APP_DATABASE_URL } = process.env
if (!ENGRAM_API_KEY || !ENGRAM_VAULT_KEY || !APP_DATABASE_URL) {
  throw new Error('Missing application configuration')
}

const engram = new Engram({
  apiKey: ENGRAM_API_KEY,
  vault: { encryptionKey: ENGRAM_VAULT_KEY },
})

await engram.vault.set('DATABASE_URL', APP_DATABASE_URL)
const env = await engram.vault.environment({ DATABASE_URL: 'DATABASE_URL' })
if (!env.DATABASE_URL) throw new Error('DATABASE_URL unavailable')
```

### Prepare an environment for a child process

`vault.environment()` maps variable names to saved Vault names. It returns a fresh object containing only the requested values in plaintext. It leaves `process.env` unchanged and reads each distinct secret once. If any entry is unavailable, invalid or fails decryption, the call rejects without returning a partial environment.

With both entries from the CLI example saved, this Node.js snippet gives a trusted script only the mapped credentials.

```typescript
import { spawn } from 'node:child_process'

const credentials = await engram.vault.environment({
  DATABASE_URL: 'DATABASE_URL',
  API_TOKEN: 'staging.token',
})

const job = spawn(process.execPath, ['integration.mjs'], {
  env: credentials,
  stdio: 'inherit',
  shell: false,
})
```

Supply any additional variables the script needs deliberately. See [Node's child process reference](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options) for environment and output options.

Use `await engram.vault.list()` for metadata or `await engram.vault.get('DATABASE_URL')` for one plaintext value. Keep decrypted objects out of logs. Use `await engram.vault.delete('DATABASE_URL')` only when you want to remove that entry permanently. Deleting an entry doesn't revoke the upstream credential or erase earlier copies.

## Automatic secret detection in conversations

A configured `engram.store()` scans each message's `content` for recognizable patterns. The CLI's `engram store` uses the same SDK path when a key is configured. Each match becomes a token like `[VAULT:vlt_…]` and an encrypted entry tied to that conversation. The rest of the message remains searchable.

```typescript
const { conversationId } = await engram.createConversation()
await engram.store({
  conversationId,
  messages: [{ role: 'user', content: 'Test host postgres://db.example.com/demo' }],
})

const { messages } = await engram.getConversation(conversationId)
const resolved = await engram.resolveSecrets(messages)
```

The last line returns messages containing decrypted values locally. Keep that result out of logs and model prompts. The SDK collects the Vault entry IDs in the messages and fetches them with `resolve_vault`, 50 IDs per request, one request after another. Each request counts toward your plan's [per-minute request limit](limits.md#rate-limiting), so a set with thousands of distinct IDs can be refused partway with a rate-limit error (status 429): resolve it in parts, a minute apart. A token stays as written when its entry is missing or doesn't decrypt with your key, such as an entry another person on a Team account saved with their own key. If a request fails, for example with a network or server error, `resolveSecrets()` rejects instead of returning partly resolved messages.

### What gets detected

The [SDK patterns](../packages/sdk/src/vault.ts) cover common formats.

| Category | Examples |
| --- | --- |
| Provider keys and access tokens | OpenAI, Anthropic, AWS, GitHub, Stripe, Slack, npm, SendGrid, Twilio, bearer tokens, JWTs |
| Private keys | PEM blocks for RSA, EC, DSA and OpenSSH keys |
| Connection strings | PostgreSQL, MySQL, Redis, MongoDB and AMQP URLs |
| Assignments | Values following names such as `password=`, `token=` and `api_key=` |
| Personal details | US Social Security and phone number patterns, email addresses and potential card numbers |
| Long tokens | Hex strings of at least 32 characters and base64-like strings of at least 40 characters |

Patterns can miss arbitrary passwords or unusual formats and can flag innocent text. They don't scan titles, tags or metadata. A named secret doesn't become a new SDK pattern. Without an encryption key, the SDK skips this step. Server-side redaction can mask some patterns only after the server receives the text. Never rely on pattern matching to protect a credential you already know about.

## Capture daemon

When enabled, the [capture daemon](../apps/cli/src/daemon/scrubber.ts) separately loads named secrets it can decrypt and keeps them in memory. It replaces exact matches of at least four characters in captured message text with `[VAULT:name]`. Shorter values, partial copies and transformed values can pass through. These name markers differ from the SDK's conversation entry IDs. `resolveSecrets()` resolves conversation entry IDs only.

- The daemon reads the Vault at startup. It normally checks names and update times every 10 minutes, fetching values when the list changes and at least every six hours. Each read can generate an audit event.
- Local `vault set` and `vault delete` signal a refresh before the next send. If the CLI warns that it couldn't notify the daemon, restart it. Changes from the SDK or another machine can wait until the next check.
- A message may enter the local queue before the first read. The daemon checks the text again before sending it. If the server refuses access or keeps returning errors for 15 minutes, sends can proceed with only the values already known.
- The daemon can't change what's already in an agent's transcript, a log or an uploaded memory. Revoke or rotate any exposed credentials with the issuing service.

### A daemon with no key

`engram install` can start the daemon at login without your shell's environment. A daemon that starts without a key can continue sending captured messages without exact matching against named secrets. Check `engram status` for warnings. If `ENGRAM_VAULT_KEY` holds the correct key, run `engram vault save-key` to save it to the owner-only file the daemon reads.

The daemon checks the key file before sends and during periodic refreshes. An unreadable file holds sends until the problem is fixed. If you remove a key file the daemon has already read, it keeps using the loaded key until it restarts. A daemon started with `ENGRAM_VAULT_KEY` keeps that key for its lifetime.

### A key that doesn't match your vault

If the daemon can't decrypt any entries and has no usable cached values, it holds sends. It retries within five minutes and checks for local changes before sending. If it decrypts only some entries, it can continue sending without protecting the rest. A daemon already holding sends waits until it can account for all entries.

1. Run `engram vault status` and `engram vault list --check`. Check the account, the key source and which entries fail.
2. Restore the original key from backup. If the daemon started with the wrong environment variable, correct it and restart the daemon with `engram stop` followed by `engram start`.
3. If you lost the key, obtain replacement credentials from their issuers. Save each replacement under the intended name with the new key. Delete obsolete entries only when you're sure you no longer need them. The daemon stops matching deleted values after refresh.

## Key management

The CLI checks `ENGRAM_VAULT_KEY` first and then `~/.engram/vault-key`. A key is 32 random bytes encoded in base64. The SDK also exports `generateVaultKey()` for applications that manage their own keys.

- `engram vault keygen --save` writes a local file with mode `0600`. Without `--save`, the command prints the key. Avoid that form in recorded sessions.
- `engram vault status` shows a short fingerprint derived from the first eight hex characters of the key's SHA-256 digest. Compare machines without copying key material. Verify decryption with `engram vault list --check`.
- `engram vault save-key` saves an existing environment key. Both save commands require `--force` to replace a different key file and back up the old key before replacement. Protect backups just as carefully as the active key.

### Key rotation

Replacing a key file doesn't re-encrypt existing data. Keep the old key available while migrating each named secret. Test decryption under the new key before retiring the old one. Historical, conversation-linked Vault entries still require their original key. There is no automatic key rotation command.

### Recovery

A lost Vault key cannot be restored by resetting your Engram password. Back up the key separately in a trusted password manager or secrets manager before storing important data. Check your backup on a second machine with `engram vault list --check` if possible.

## MCP tools

API-key clients use these tools with the corresponding scopes. The CLI and SDK encrypt each value using AES-256-GCM with a fresh 12-byte IV. The service stores ciphertext and IVs alongside visible metadata, including names for named entries, secret types, timestamps, organization IDs and applicable conversation IDs. Never send plaintext to `vault_set`.

| Tool | Scope | Data |
| --- | --- | --- |
| `vault_set` | `write` | Upsert a named entry with `name`, `encrypted_value`, `iv` and optional `secret_type` |
| `vault_get` | `read` | Fetch the encrypted entry by name for local decryption |
| `vault_list` | `read` | List names, types and timestamps |
| `vault_delete` | `delete` | Permanently remove a named entry |
| `append_messages` | `write` | Store message tokens and their encrypted `vault_entries` together |
| `resolve_vault` | `read` | Retrieve encrypted conversation entries by `vault_ids` |

External OAuth memory connectors omit the Vault tools and the `vault_entries` argument of `append_messages`. Deleting a conversation removes its linked entries. Named secrets belong to the organization and have an independent lifecycle. See the [API reference](./api-reference.md) for wire formats.
