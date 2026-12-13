# @getengram/cli

Command-line interface for [Engram](https://getengram.app) — persistent memory for AI agents.

## Install

```bash
# npm
npm install -g @getengram/cli

# or run directly
npx @getengram/cli search "your query"
```

## Setup

For an existing account, run `engram login`. To create a free account, run `engram signup`. Interactive sign-in and many CLI commands can start background capture of coding sessions. To try Vault alone, set `ENGRAM_NO_AUTOCAPTURE=1` **before** signing in and keep it set in that shell. It leaves a running daemon alone.

```bash
export ENGRAM_NO_AUTOCAPTURE=1
engram login
```

For automation, inject `ENGRAM_API_KEY` through your environment.

## Try Vault

Pass a saved secret to one trusted command by name. For a new Vault on CLI 0.8.0 or later, run these commands in a POSIX shell. If you've used Vault before, restore your original key and choose an unused name. Saving to an existing name replaces its value.

```bash
# Only for a new Vault. Back up ~/.engram/vault-key securely.
engram vault keygen --save

printf '%s' 'demo-only' | engram vault set ENGRAM_DEMO --stdin --json
engram vault run ENGRAM_DEMO -- node -e 'if (!process.env.ENGRAM_DEMO) process.exit(1); console.log("Secret available")'
```

The first command saves a local encryption key. Engram can't recover a lost key. The write returns `{"stored":true,"name":"ENGRAM_DEMO"}` and the test prints `Secret available`. You can remove the sample with `engram vault delete ENGRAM_DEMO`.

For a real application, save values from variables your environment already supplies. The CLI encrypts them before upload. Use `ENV_NAME=vault.name` to map a saved name to the variable your app expects.

```bash
engram vault set DATABASE_URL --from-env APP_DATABASE_URL --json
engram vault set staging.token --from-env STAGING_TOKEN --json
engram vault run --check --json DATABASE_URL API_TOKEN=staging.token
engram vault run DATABASE_URL API_TOKEN=staging.token -- npm test
```

With `--check --json`, success writes `{"verified":true,"count":2}` for these two bindings. On failure, stdout stays empty and the CLI exits nonzero. Use the exit status to decide whether to continue.

The CLI reads only the requested Vault entries and leaves the parent shell unchanged. The command inherits the rest of your environment except `ENGRAM_API_KEY` and `ENGRAM_VAULT_KEY`. It and its subprocesses can still read or print credentials. Review the executable and scripts first. Engram passes their output through unchanged.

Use `engram vault list --check` to check decryption without showing values. `engram vault get` prints plaintext, including with `--json`. ChatGPT and other OAuth memory connectors have no Vault tools. [Read the Vault guide](https://getengram.app/docs/vault).

## Commands

### Authentication

```bash
engram login               # Sign in and save an API key
engram auth logout         # Remove credentials
engram auth status         # Show auth status
```

### Conversations

```bash
# List all conversations
engram conversations list
engram conversations list --agent my-agent --tags prod,deploy

# Create a conversation
engram conversations create --title "Deploy Log" --tags prod

# Get conversation with messages
engram conversations get conv_abc123

# Delete a conversation
engram conversations delete conv_abc123 --force
```

### Store Messages

```bash
# Store a message
engram store -c conv_abc123 "Deployed v2.1.0 to production"

# Store with specific role
engram store -c conv_abc123 --role assistant "Deploy complete"

# Store tool output
engram store -c conv_abc123 --role tool --tool deploy "Success: v2.1.0"

# Pipe from stdin
echo "log output here" | engram store -c conv_abc123 --file -

# Store from file
engram store -c conv_abc123 --file ./deploy.log
```

### Search

```bash
# Semantic search across all memory
engram search "when did we deploy v2"

# Limit results
engram search "error handling" --limit 5

# Search within a conversation
engram search "config change" --conversation conv_abc123

# Filter by tags
engram search "production issues" --tags prod,api
```

### Output Formats

Use `--json` for machine-readable results on commands that support it.

```bash
engram conversations list --json
engram search "deploy" --json | jq '.results[0].score'
```

## Configuration

The CLI keeps your API key and capture exclusions in `~/.engram/config.json`. If the file exists but can't be read, capture and commands that would update it pause. Run `engram status` for details.

### Environment Variables

| Variable | Description |
|----------|-------------|
| `ENGRAM_API_KEY` | API key (overrides saved config) |
| `ENGRAM_VAULT_KEY` | Base64-encoded 32-byte Vault key. Overrides `~/.engram/vault-key`. |
| `ENGRAM_NO_AUTOCAPTURE` | Set to `1` to prevent CLI commands from starting capture automatically in this environment. |
| `ENGRAM_BASE_URL` | Custom endpoint (default: `https://mcp.getengram.app`) |

## Examples

### Log agent sessions

```bash
# Create a session
CONV=$(engram conversations create --title "Agent Run $(date +%F)" --json | jq -r '.conversationId')

# Store messages as the agent runs
engram store -c $CONV "User asked to refactor auth module"
engram store -c $CONV --role assistant "Analyzing auth module..."
engram store -c $CONV --role tool --tool code_review "Found 3 issues"

# Later, search across all sessions
engram search "auth module issues"
```

### Pipe build output

```bash
npm run build 2>&1 | engram store -c conv_builds --file -
```

### Export conversation as JSON

```bash
engram conversations get conv_abc123 --json > conversation.json
```

## License

MIT — [getengram.app](https://getengram.app)
