import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HostAdapter, OnMessages } from "./types.js";
import { Parser } from "./parser.js";
import { CodexParser } from "./codex-parser.js";
import { DshParser, dshGeneration } from "./dsh-parser.js";
import { zstdDecoder } from "./zstd-frames.js";

// Registry of capturable hosts (engram#261). Add a host by adding an
// adapter here — the watcher, syncer, and status are all host-agnostic.

const claudeCodeAdapter: HostAdapter = {
  id: "claude-code",
  label: "Claude Code",
  watchDir: join(homedir(), ".claude", "projects"),
  available() {
    return existsSync(this.watchDir);
  },
  createParser(onMessages: OnMessages) {
    return new Parser(onMessages);
  },
};

const codexAdapter: HostAdapter = {
  id: "codex",
  label: "Codex CLI",
  watchDir: join(homedir(), ".codex", "sessions"),
  available() {
    return existsSync(this.watchDir);
  },
  createParser(onMessages: OnMessages) {
    return new CodexParser(onMessages);
  },
};

/** $DSH_HOME/sessions, DSH_HOME defaulting to ~/.dsh. */
function dshSessionsDir(): string {
  const home = process.env.DSH_HOME?.trim();
  return join(home ? resolve(home) : join(homedir(), ".dsh"), "sessions");
}

/** The dsh session log generations beside `filePath`, in its encoding. */
function dshSiblings(filePath: string): { path: string; gen: number }[] {
  const zstd = filePath.endsWith(".zstd");
  const dir = dirname(filePath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: { path: string; gen: number }[] = [];
  for (const name of names) {
    if (name.endsWith(".zstd") !== zstd) continue;
    const gen = dshGeneration(name);
    if (gen !== null) out.push({ path: join(dir, name), gen });
  }
  return out;
}

/** The DeepSeek Harness host (engram#800). `sessionsDir` is for tests. */
export function createDshAdapter(sessionsDir = dshSessionsDir()): HostAdapter {
  return {
    id: "deepseek-harness",
    label: "DeepSeek (dsh)",
    watchDir: sessionsDir,
    available() {
      return existsSync(this.watchDir) && this.unavailableReason!() === null;
    },
    unavailableReason() {
      if (zstdDecoder()) return null;
      return `needs Node 22.15 or later to read its sessions (this is Node ${process.versions.node})`;
    },
    createParser(onMessages: OnMessages) {
      return new DshParser(onMessages);
    },
    // <root>/--<cwd>--/<session-id>/session[.vN].jsonl[.zstd], the highest
    // generation only: a lower one is a format migration's preserved source.
    isTranscript(filePath: string) {
      const gen = dshGeneration(filePath);
      if (gen === null) return false;
      if (resolve(dirname(dirname(dirname(filePath)))) !== resolve(this.watchDir)) return false;
      return dshSiblings(filePath).every((s) => s.gen <= gen);
    },
    supersedes(filePath: string) {
      const gen = dshGeneration(filePath) ?? 0;
      return dshSiblings(filePath)
        .filter((s) => s.gen < gen)
        .sort((a, b) => a.gen - b.gen)
        .map((s) => s.path);
    },
  };
}

export const ALL_ADAPTERS: HostAdapter[] = [claudeCodeAdapter, codexAdapter, createDshAdapter()];

/** Adapters whose host is actually installed on this machine. */
export function availableAdapters(): HostAdapter[] {
  return ALL_ADAPTERS.filter((a) => a.available());
}
