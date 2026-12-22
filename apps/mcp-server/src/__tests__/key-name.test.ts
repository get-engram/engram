import { describe, it, expect } from "vitest";
import { KEY_NAME_MAX, keyName } from "../services/key-name.js";

describe("an API key's name (keyName)", () => {
  it("is 'default' when absent, null or blank", () => {
    for (const raw of [undefined, null, "", "   ", "\u202e\u200f", "\u0000\t\n"]) {
      expect(keyName(raw), JSON.stringify(raw)).toBe("default");
    }
  });

  it("refuses anything but a string", () => {
    for (const raw of [42, true, {}, [], ["name"], new Array(1_000).fill(0)]) {
      expect(keyName(raw), JSON.stringify(raw).slice(0, 40)).toBeNull();
    }
  });

  it("keeps an ordinary name as it is, trimmed", () => {
    expect(keyName("  Laptop — Work ")).toBe("Laptop — Work");
    expect(keyName("ci-deploy")).toBe("ci-deploy");
    expect(keyName("Café ☕ 2026")).toBe("Café ☕ 2026");
  });

  it("removes control and bidirectional formatting characters", () => {
    expect(keyName("ad\u202emin\u0007\u0085 key\u2066x\u2069\u061c\u200e")).toBe("admin keyx");
  });

  it("drops lone surrogates", () => {
    expect(keyName("a\ud800b\udc00c")).toBe("abc");
  });

  it("cuts a long name to KEY_NAME_MAX code points, never half a character", () => {
    expect(KEY_NAME_MAX).toBe(100);
    expect(keyName("k".repeat(10_000))).toBe("k".repeat(100));
    expect(keyName("😀".repeat(150))).toBe("😀".repeat(100));
    // Here the first 200 UTF-16 units end halfway through a character.
    const cut = keyName(`a${"😀".repeat(120)}`)!;
    expect(cut).toBe(`a${"😀".repeat(99)}`);
    expect(Array.from(cut)).toHaveLength(100);
    // A seat key's name, as the dashboard's Rotate sends it back.
    const seat = `Seat — ${"a".repeat(120)}@example.com`;
    expect(keyName(seat)).toBe(Array.from(seat).slice(0, 100).join(""));
  });
});
