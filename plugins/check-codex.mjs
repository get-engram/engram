// Local install smoke test. Use a disposable Codex profile and never log in.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "engram-codex-"));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  CODEX_HOME: join(home, ".codex"),
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local", "share"),
};
function codex(...args) {
  return JSON.parse(execFileSync("codex", [...args, "--json"], {
    env, cwd: home, encoding: "utf8", timeout: 30_000,
  }));
}

try {
  mkdirSync(env.CODEX_HOME);
  const market = codex("plugin", "marketplace", "add", repo);
  assert.equal(market.marketplaceName, "get-engram");
  const plugin = codex("plugin", "add", "engram@get-engram");
  const installed = (path) => readFileSync(join(plugin.installedPath, path));
  assert.equal(plugin.pluginId, "engram@get-engram");
  assert.equal(plugin.authPolicy, "ON_INSTALL");
  assert.deepEqual(installed("assets/logo.png"), readFileSync(join(repo, "assets/engram-icon-512.png")));
  for (const name of ["resume-project", "save-handoff", "vault-guide"]) {
    assert.ok(installed(`skills/${name}/SKILL.md`).toString().includes(`name: ${name}\n`));
    assert.ok(installed(`skills/${name}/agents/openai.yaml`).toString().includes(`$${name}`));
  }
  // Installation alone succeeds even when the client rejects mcp.json.
  const server = codex("mcp", "list").find((s) => s.name === "engram");
  assert.ok(server?.enabled, "Codex did not load the Engram server");
  assert.equal(server.transport.type, "streamable_http");
  assert.equal(server.transport.url, "https://mcp.getengram.app/mcp");
  console.log("Codex loaded Engram, its three skills and its remote MCP server.");
} finally {
  rmSync(home, { recursive: true, force: true });
}
