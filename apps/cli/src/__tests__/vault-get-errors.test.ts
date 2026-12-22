import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthenticationError, EngramError, TimeoutError, type Engram } from "@getengram/sdk";

// `engram vault get` said "wrong vault key or corrupted data" for any error,
// a request that failed included: a refused name, an expired API key, the
// network. Only a value that doesn't decrypt here is the vault key's fault.

const { home } = vi.hoisted(() => ({ home: { dir: "" } }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => home.dir,
}));
home.dir = mkdtempSync(join(tmpdir(), "engram-vault-get-home-"));
process.on("exit", () => rmSync(home.dir, { recursive: true, force: true }));

const { vaultGet } = await import("../commands/vault.js");

const WRONG_KEY = /wrong vault key/;

describe("engram vault get, when reading fails", () => {
  let errs: string[];
  let exits: Array<number | undefined>;

  beforeEach(() => {
    errs = [];
    exits = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errs.push(args.join(" ")));
    // Exiting stops the command: a throw does the same here.
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exits.push(code);
      throw new Error(`exit ${code}`);
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const failing = (err: unknown) => ({ vault: { get: vi.fn(async () => Promise.reject(err)) } }) as unknown as Engram;

  async function run(err: unknown): Promise<string> {
    await expect(vaultGet(failing(err), ["DEPLOY_TOKEN"], {})).rejects.toThrow("exit 1");
    expect(exits).toEqual([1]);
    return errs.join("\n");
  }

  it("blames the vault key for a value that doesn't decrypt here", async () => {
    const said = await run(new DOMException("The operation failed for an operation-specific reason", "OperationError"));
    expect(said).toMatch(WRONG_KEY);
  });

  it.each([
    ["the network", new EngramError("Network error: fetch failed"), "Network error: fetch failed"],
    ["a timeout", new TimeoutError(), "Request timed out"],
    ["an API key the server refused", new AuthenticationError(), "Invalid or missing API key"],
    ["another secret's answer", new EngramError("The Vault returned a different secret than requested."), "different secret"],
    ["an HTTP error with no message", new EngramError("", "undefined", 503), "HTTP 503"],
  ])("names the failure, not the vault key, for %s", async (_what, err, said) => {
    const text = await run(err);
    expect(text).toContain(`Couldn't read "DEPLOY_TOKEN": `);
    expect(text).toContain(said);
    expect(text).not.toMatch(WRONG_KEY);
  });
});
