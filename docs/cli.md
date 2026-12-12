# CLI Reference — @getengram/cli

Command-line interface for Engram. Store and search agent memory from your terminal.

## Install

```bash
npm install -g @getengram/cli
```

Or use without installing:

```bash
npx @getengram/cli search "your query"
```

## Authentication

Interactive sign-in and many authenticated commands can start background capture of coding sessions. To use Vault alone, export `ENGRAM_NO_AUTOCAPTURE=1` before signing in. Leave it set for subsequent commands. This setting has no effect on an already running daemon.

```bash
export ENGRAM_NO_AUTOCAPTURE=1
engram login             # Or use engram signup to create a free account
engram auth status
```

Run `engram auth logout` to remove the saved key. For automation, inject `ENGRAM_API_KEY` into the environment. It overrides the key saved in `~/.engram/config.json`. The older `engram auth login <api-key>` form puts the key in the argument list, where it may be logged.

## Commands

### engram conversations list

List all conversations.

```bash
engram conversations list
engram conversations list --agent my-bot --tags prod,api
engram conversations list --sort message_count --order desc
engram conversations list --limit 5 --json
```

| Flag | Description |
|------|-------------|
| `--agent <id>` | Filter by agent ID |
| `--tags <a,b>` | Filter by tags (comma-separated) |
| `--sort <field>` | Sort by: `created_at`, `updated_at`, `message_count` |
| `--order <dir>` | Sort direction: `asc`, `desc` |
| `--limit <n>` | Max results |
| `--json` | Output as JSON |

### engram conversations create

Create a new conversation.

```bash
engram conversations create --title "Deploy Log" --tags prod,deploy --agent deploy-bot
```

| Flag | Description |
|------|-------------|
| `--title <text>` | Conversation title |
| `--agent <id>` | Agent identifier |
| `--tags <a,b>` | Tags (comma-separated) |
| `--json` | Output as JSON |

### engram conversations get

Retrieve a conversation with all its messages.

```bash
engram conversations get conv_abc123
engram conversations get conv_abc123 --limit 50
engram conversations get conv_abc123 --json
```

### engram conversations delete

Delete a conversation and all its data.

```bash
engram conversations delete conv_abc123 --force
```

The `--force` flag is required to confirm deletion.

### engram store

Store a message in a conversation.

```bash
# Store text
engram store -c conv_abc "Deployed v2.1.0 to production"

# Specify role
engram store -c conv_abc --role assistant "Deploy successful"

# Tool output
engram store -c conv_abc --role tool --tool deploy "exit code 0"

# From stdin
echo "build output" | engram store -c conv_abc --file -

# From file
engram store -c conv_abc --file ./deploy.log
```

| Flag | Description |
|------|-------------|
| `-c, --conversation <id>` | Conversation ID (required) |
| `--role <role>` | Message role: `user`, `assistant`, `system`, `tool` (default: `user`) |
| `--tool <name>` | Tool name (for tool messages) |
| `--file <path>` | Read content from file (use `-` for stdin) |
| `--json` | Output as JSON |

### engram search

Semantic search across all stored conversations.

```bash
engram search "when did we deploy v2"
engram search "error handling" --limit 5
engram search "auth issues" --tags prod --conversation conv_abc
engram search "deploy" --json
```

| Flag | Description |
|------|-------------|
| `--limit <n>` | Max results (1–50, default: 10) |
| `--conversation <id>` | Limit to specific conversation |
| `--tags <a,b>` | Filter by tags |
| `--json` | Output as JSON |

Output shows relevance score, conversation ID, and matched text:

```
[80.4%] conv_Y4KAdWuDUTAobIAi3toSC seq 1–3
  [system]: Building Engram Phase 2...
  [assistant]: Codebase analysis complete...
  [user]: User wants npm and brew distribution...
```

### engram vault keygen

Generate a new AES-256 vault encryption key for client-side secret encryption.

```bash
# Print key to stdout
engram vault keygen

# Save to ~/.engram/vault-key (permissions 600)
engram vault keygen --save
```

It also prints the key's fingerprint, which `engram vault status` shows too. With `--save`, it shows none of the key itself.

Back up the file securely. Engram can't recover a lost key. When no file is present, `--save` tries to list your named secrets. If it finds any, it refuses to generate a new key unless you add `--force`. If it can't check the account, it may still generate one. Restore your original key if you've used Vault before. [Learn how to troubleshoot key mismatches](./vault.md#a-key-that-doesnt-match-your-vault).

| Flag | Description |
|------|-------------|
| `--save` | Save key to `~/.engram/vault-key` |
| `--force` | Replace a key in the file (backed up first), or save a new key over a vault that holds secrets |

### engram vault save-key

Save the key in `ENGRAM_VAULT_KEY` to `~/.engram/vault-key` (permissions 600), where the daemon started at login reads it.

```bash
engram vault save-key

# The file holds a different key: replace it (the file's key is backed up first)
engram vault save-key --force
```

The daemon that `engram install` starts at login may not get your shell's variables: launchd never passes them on macOS, and systemd and Windows may not. With the key only in `ENGRAM_VAULT_KEY`, that daemon has no vault key, and your vault's secrets aren't removed from what it captures. `engram install`, `engram status` and `engram vault status` say so when `~/.engram/vault-key` doesn't hold the key in `ENGRAM_VAULT_KEY`.

It saves only a vault key (32 bytes, base64-encoded), and never replaces a different key without `--force`, nor a file it can't read.

A daemon already running reads the file again before it sends, so it uses the key saved there from its next send on, with no restart, unless it was started with `ENGRAM_VAULT_KEY` set, which it goes on using. `engram vault save-key` and `engram vault keygen --save` say which.

| Flag | Description |
|------|-------------|
| `--force` | Replace a different key in the file, after backing it up to `~/.engram/vault-key.bak-<time>` |

### engram vault set

Create a named secret or replace its existing value. The CLI needs an Engram API key with write access and the local vault encryption key. It encrypts the value before upload.

```bash
# Save a credential injected into the harness environment
engram vault set DATABASE_URL --from-env APP_DATABASE_URL --json

# Save the exact UTF-8 contents of a mounted secret, including its final newline
engram vault set SIGNING_KEY --stdin --json < /run/secrets/signing-key
```

| Flag | Description |
|------|-------------|
| `--from-env <variable>` | Read the value of this environment variable locally. Pass the variable's name without a `$` prefix. |
| `--stdin` | Read UTF-8 text from standard input, preserving whitespace. Implicit piped input uses the legacy behavior of trimming surrounding whitespace. |
| `--value <val>` | Supply the value directly. This and the positional form expose the value in the command arguments. |
| `--json` | On success, write a receipt such as `{"stored":true,"name":"DATABASE_URL"}` to stdout. |

Choose one value source. The CLI accepts nonempty text up to 49,136 UTF-8 bytes. An unset or empty source variable, malformed UTF-8 on explicit stdin, or conflicting sources produce a nonzero exit status before upload.

The capture daemon can replace exact matches for values of at least four characters that it has loaded with a working Vault key. Saving locally signals it to refresh before the next send. Remote changes can take longer. [See the capture limits](./vault.md#capture-daemon).

### engram vault run

Requires CLI 0.8.0 or later, an Engram API key with read access and the local Vault key. Pass one or more saved names before `--`, then the executable and its arguments.

```bash
engram vault run DATABASE_URL -- npm test
engram vault run DATABASE_URL API_TOKEN=staging.token -- node app.js --port 3000
```

A bare name sets the variable of the same name. In `API_TOKEN=staging.token`, `API_TOKEN` is the child's environment variable and `staging.token` is the saved name. Use an alias for names containing dots or hyphens. Both sides are names. Never put the secret value in the command line.

Variable names must match `^[A-Za-z_][A-Za-z0-9_]*$` and be unique even when ignoring case. Reserved targets include `ENGRAM_API_KEY`, `ENGRAM_VAULT_KEY`, `PATH`, `NODE_OPTIONS`, `LD_PRELOAD` and names beginning with `DYLD_`. Values must be nonempty and contain no NUL characters.

The CLI fetches and decrypts the requested entries locally before launching the command. If a secret is missing or can't be decrypted, the command won't start. Engram starts the executable directly without a shell. It forwards the arguments and returns the child’s exit code on normal exit. A missing executable returns 127. A permission error returns 126.

Run only trusted software. The child inherits the current environment except `ENGRAM_API_KEY` and `ENGRAM_VAULT_KEY`, with the requested variables set for that process. It inherits your user permissions and can access local files. It and its subprocesses can print or transmit values. Output passes through unfiltered. Your shell's environment stays unchanged.

### engram vault get

Decrypt a named secret and **print its plaintext value**. The JSON form also contains the value. Avoid running this in an agent session. Use `vault run` to supply credentials to a trusted command or `vault list --check` to check decryption.

```bash
engram vault get DATABASE_URL
engram vault get DATABASE_URL --json
```

### engram vault list

List all named secrets. Shows names and metadata only — never values.

```bash
engram vault list
# NAME            TYPE                 UPDATED
# DATABASE_URL    connection_string    2026-05-25
# OPENAI_KEY      api_key              2026-05-25

engram vault list --json

# Which secrets decrypt with your vault key (values are never shown)
engram vault list --check
```

| Flag | Description |
|------|-------------|
| `--json` | Output as JSON |
| `--check` | Read each secret and say which don't decrypt with your vault key: saved with another. With `--json`, each has `decrypts`: `true`, `false`, or `null` when it couldn't be checked |

### engram vault delete

Delete a named secret permanently.

```bash
engram vault delete DATABASE_URL
```

A capture daemon running on this machine reads the vault again before it sends anything more, and no longer removes the secret from what it sends.

### engram vault status

Check vault configuration status.

```bash
engram vault status
# Vault: configured (key at /Users/you/.engram/vault-key)
# Key fingerprint: 5e0f13c9

# With ENGRAM_VAULT_KEY set, and the file without it:
# Vault: configured (key in ENGRAM_VAULT_KEY)
# Key fingerprint: 5e0f13c9
#   ~/.engram/vault-key isn't there: a daemon started at login may not have this key.
#   To save it there, readable only by you: engram vault save-key
```

The fingerprint is the first 8 hex characters of the SHA-256 of the key's 32 bytes. Different fingerprints mean different keys. If they match, use `engram vault list --check` to verify decryption. A key the SDK can't read shows `Vault: invalid key (not base64)`, or `(expected 32 bytes, got N)`, and no fingerprint.

### engram help

Show help text with all commands and options.

```bash
engram help
engram --help
```

### engram version

```bash
engram version
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `ENGRAM_API_KEY` | API key (overrides `~/.engram/config.json`) | — |
| `ENGRAM_BASE_URL` | Custom Engram endpoint | `https://mcp.getengram.app` |
| `ENGRAM_VAULT_KEY` | Base64-encoded 32-byte encryption key. Overrides `~/.engram/vault-key`. See `engram vault save-key` for the daemon. | — |
| `ENGRAM_NO_AUTOCAPTURE` | Set to `1` to prevent CLI commands from starting capture automatically in this environment. | — |

## Configuration File

Credentials are stored in `~/.engram/config.json`:

```json
{
  "apiKey": "engram_sk_live_...",
  "baseUrl": "https://mcp.getengram.app"
}
```

It also holds the folders excluded from capture (`engram exclude`) and whether you stopped capture (`engram stop`). If the file is there but can't be read (it isn't valid JSON after a hand edit, say), Engram doesn't guess: capture waits, so nothing from an excluded folder is sent and nothing is skipped, and commands that would save the file stop instead of replacing your key and exclusions. `engram status` says what is wrong. Once the file reads again, capture picks up where it stopped within 5 minutes. No file at all means no settings.

If the file can be read but not written (it's read-only, say, or the disk is full), `engram stop` still stops the daemon and `engram uninstall` still turns off start at login, but each says that it couldn't record capture as off, why, and what fixes it, and exits 1: until it is recorded, the next engram command starts the daemon again.

`engram signup` and `engram login` check that the file can be written before they ask the server for anything, as the new API key they get is saved there, and `engram auth login` checks before it sends the key to be checked. If it can't be written, they say why and what fixes it, and exit 1. `engram auth logout` and `engram exclude add` and `remove` say the same when their save fails, and what that means for the command. A full disk is found only by writing: if `engram signup` or `engram login` then can't save the key it got, it says so. The account `engram signup` made can't be used; the key `engram login` made is listed at getengram.app/dashboard as "CLI login", for you to delete.

The background daemon reads the key and `baseUrl` together, every few seconds, so `engram auth login` or a new `baseUrl` takes effect without a restart. A different key or server is a different account: what was captured for one is sent only to its own server, with a key of its own account, and waits on this machine until then. While the file can't be read, the daemon sends nothing; it never falls back to the default server. `ENGRAM_API_KEY` or `ENGRAM_BASE_URL` set for the daemon stays fixed for its lifetime.

With both `ENGRAM_API_KEY` and `ENGRAM_BASE_URL` set, commands that only use the key and server run without the file.

## Daemon Log

The capture daemon (`engram start`) writes what it does to `~/.engram/daemon.log`, readable only by you. If the log can't be written (it was made read-only, say, or a `sudo engram start` from before 0.7.0 left it owned by root), the daemon runs and captures without it. When systemd runs it (on Linux, after `engram install`), its output goes to the journal (`journalctl --user -u engram`); otherwise it isn't kept. `engram start` and `engram status` say so, and what fixes it. Once the log can be written again, `engram stop` and then `engram start` have the daemon write to it.

## Scripting Examples

### Create and populate a session

```bash
CONV=$(engram conversations create --title "Build $(date +%F)" --json | jq -r '.conversationId')
npm run build 2>&1 | engram store -c $CONV --file -
npm test 2>&1 | engram store -c $CONV --role tool --tool test --file -
engram store -c $CONV --role assistant "Build and tests complete"
```

### Search and pipe to jq

```bash
engram search "deploy" --json | jq '.results[] | {score, text: .chunkText[:80]}'
```

### Export a conversation

```bash
engram conversations get conv_abc --json > conversation-backup.json
```

For the whole account, use the paged [export endpoint](api-reference.md#export) with your API key, or the dashboard's export download.
