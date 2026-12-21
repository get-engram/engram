import { describe, expect, it, vi } from "vitest";
import { withOrgWriter, withPageWriters } from "../services/move-writers.js";
import type { Env } from "../types.js";

describe("move writer tickets", () => {
  it("logs a failed release without losing the result or hiding the write failure", async () => {
    const prepare = (sql: string) => ({
      bind: () => ({
        run: async () => {
          if (sql.startsWith("DELETE")) throw new Error("release failed");
          return { meta: { changes: 1 } };
        },
        all: async () => ({ results: [{ organization_id: "org_test" }] }),
      }),
    });
    const env = { DB: { prepare }, SHARD_A: {} } as unknown as Env;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const append = vi.fn(async () => "saved");
      expect(await withOrgWriter(env, "org_test", append)).toBe("saved");
      expect(append).toHaveBeenCalledOnce();
      const fail = async () => { throw new Error("copy failed"); };
      await expect(withPageWriters(env, "SHARD_A", [{ organization_id: "org_test" }], fail))
        .rejects.toThrow("copy failed");
      expect(log).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("failed to release writer ticket"), expect.any(Error));
    } finally {
      log.mockRestore();
    }
  });

  it("does not touch the catalog for an empty write set", async () => {
    const prepare = vi.fn();
    const env = { DB: { prepare }, SHARD_A: {} } as unknown as Env;
    await withPageWriters(env, "SHARD_A", [], async () => {});
    expect(prepare).not.toHaveBeenCalled();
  });
});
