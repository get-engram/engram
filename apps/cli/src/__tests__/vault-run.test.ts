import { describe, expect, it, vi } from "vitest";
import { EngramError, type Engram } from "@getengram/sdk";
import { childEnvironment, parseVaultRun, vaultRun } from "../commands/vault-run.js";

describe("vault run", () => {
  it("forwards child arguments exactly and maps dotted Vault names", () => {
    const tail = ["--check", "--json", "--", "-x", "", "$HOME", ";", "--help", "--help"];
    expect(parseVaultRun(["USER_KEY", "TOKEN=stage.read-key", "--", "cmd", ...tail])).toEqual({
      bindings: { USER_KEY: "USER_KEY", TOKEN: "stage.read-key" }, command: "cmd", argv: tail,
    });
  });

  it("rejects ambiguous syntax without repeating potentially sensitive input", () => {
    for (const args of [
      ["--check", "--json"], ["--check", "--json", "TOKEN", "--json"],
      ["--json", "TOKEN", "--", "cmd"],
      ["--check"], ["--check", "TOKEN", "--", "cmd"], [], ["--", "cmd"], ["A", "--"], ["A", "cmd"], ["A", "A=other", "--", "cmd"],
      ["--unknown", "--", "cmd"], ["A=bad=sample", "--", "cmd"], ["A=", "--", "cmd"],
    ]) {
      expect(() => parseVaultRun(args)).toThrow(/Usage|only once/);
    }
  });

  it("checks aliases through the SDK and prints only the count", async () => {
    const environment = vi.fn().mockResolvedValue({ TOKEN: "private", KEY: "secret" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const request = parseVaultRun(["--check", "TOKEN=stage.token", "KEY"]);
      const client = { vault: { environment } } as unknown as Engram;
      await expect(vaultRun(client, request)).resolves.toBe(0);
      expect(environment).toHaveBeenCalledWith({ TOKEN: "stage.token", KEY: "KEY" });
      expect(log.mock.calls).toEqual([["Vault bindings verified: 2"]]);
      environment.mockRejectedValueOnce(new Error("private"));
      await expect(vaultRun(client, request)).rejects.toThrow(/^Vault decryption failed/);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it("strips Engram keys without changing the parent", () => {
    const env = Object.freeze({ PATH: "/bin", ENGRAM_API_KEY: "fake", engram_vault_key: "fake", TOKEN: "stale" });
    expect(childEnvironment(env, { TOKEN: "fresh" })).toEqual({ PATH: "/bin", TOKEN: "fresh" });
    expect(env.TOKEN).toBe("stale");
  });

  it("does not print raw server error messages, even with a spoofed error code", async () => {
    const client = { vault: { environment: async () => { throw new EngramError("raw body", "vault_binding"); } } };
    const run = vaultRun(client as unknown as Engram, parseVaultRun(["TOKEN", "--", "cmd"]));
    await expect(run).rejects.toThrow(/^Could not load Vault secrets/);
  });
});
