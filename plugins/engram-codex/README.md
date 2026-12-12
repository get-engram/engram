# Engram for Codex

Come back to a repository, find the decision that led to a change, and compare it with the current checkout. This plugin includes three skills and an OAuth connection to the Engram memory server.

## Install

Use a Codex CLI with `codex plugin add`. If Engram already appears in `codex mcp list`, you can keep using that connection for ordinary memory requests. Check the existing configuration before adding another server with the same name.

```sh
codex plugin marketplace add get-engram/engram
codex plugin add engram@get-engram
```

Sign in to Engram when prompted. If you still need to sign in, run `codex mcp login engram`. Start a new session in your repository and check `/mcp` for Engram.

## Try it

| Skill | Ask Codex |
| --- | --- |
| Resume a project | Where did we leave off in Atlas? Check Engram against this branch before editing anything. |
| Save a handoff | Save a private handoff in Engram. Include the decision, tests we ran and what remains open. |
| Vault guide | How can I check my Vault entries locally without displaying any values? |

A handoff is one note in Engram. The save skill requests private visibility unless you explicitly ask to share with the organization. Keep sensitive information out of titles and notes. The resume skill treats past conversations as context and checks them against the repository.

The plugin does not start a daemon, capture transcripts automatically or give the OAuth connector access to Vault. The separate [Engram CLI](https://getengram.app/docs/cli#daemon-auto-capture) can capture sessions if you enable it. A local shell can access files and processes according to its permissions.

## Maintain the plugin

Run `node plugins/check-codex.mjs` from the repository root with Codex on PATH. The smoke test installs from this checkout in an isolated profile and checks the installed files and the MCP endpoint without signing in. The server discovers OAuth settings at runtime.

To uninstall, run `codex plugin remove engram@get-engram`. If you no longer want the marketplace, run `codex plugin marketplace remove get-engram`.
