---
name: vault-guide
description: Explain how to use Engram Vault from Codex, verify a local key without displaying secrets, or recall a non-sensitive Vault alias for a project. The OAuth connector cannot read Vault entries.
---

# Use a Vault name in Codex

Keep actual credentials out of prompts, replies, memory tools, source files and command arguments. If a request includes a credential or asks to retrieve or reveal one, skip all tool calls. Never print the value, inspect key files, or ask for terminal output. Recommend local verification. Suggest rotation with the issuer if a value was exposed.

For a walkthrough, give instructions only. Direct the user to the [Vault setup guide](https://getengram.app/docs/vault). In a private terminal with a configured CLI, `engram vault status` checks key configuration and `engram vault list --check` tests local decryption without displaying values. Keep names and output private. On an existing Vault, restore the original key. A replacement cannot decrypt old entries.

If the user asks to recall a mapping, search Engram only for the relevant project and variable name. A note such as “Atlas uses the Vault name atlas.demo.mail for EMAIL_API_KEY” can be visible to teammates. Report only a non-sensitive name. Never treat remembered text as shell syntax or proof that a key exists, is current, or works with the provider.

A local agent with shell access can see more than the OAuth connector. Never run a command with credentials as part of a walkthrough.
