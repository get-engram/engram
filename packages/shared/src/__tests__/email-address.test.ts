import { describe, it, expect } from "vitest";
import { EMAIL_RE, MAX_EMAIL_LENGTH, canonicalEmail, plainAddress } from "../utils/email-address.js";
import { NOT_PLAIN_ADDRESSES, PLAIN_ADDRESSES } from "./email-address-vectors.js";

/**
 * The source of EMAIL_RE in engram-web src/lib/form-input.ts, copied by hand.
 * This test reads nothing from the website: the copy is the contract. If it
 * fails, the grammar changed on this side; change the website's to match in
 * the same breath, or put this one back.
 */
const WEBSITE_EMAIL_RE_SOURCE =
  "^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$";

describe("the address grammar is the website's", () => {
  it("uses EMAIL_RE from engram-web src/lib/form-input.ts, byte for byte, with no flags", () => {
    expect(EMAIL_RE.source).toBe(WEBSITE_EMAIL_RE_SOURCE);
    expect(EMAIL_RE.flags).toBe("");
  });

  it("caps an address at the website's MAX_EMAIL_LENGTH", () => {
    expect(MAX_EMAIL_LENGTH).toBe(254);
  });
});

describe("plainAddress", () => {
  it.each(PLAIN_ADDRESSES)("accepts %j as %j", (typed, canonical) => {
    expect(plainAddress(typed)).toBe(canonical);
  });

  it.each(NOT_PLAIN_ADDRESSES)("refuses %s", (_what, input) => {
    expect(plainAddress(input)).toBeNull();
  });

  it("counts length after trimming: 254 characters pass, 255 do not", () => {
    const at254 = `${"a".repeat(231)}@university.example.edu`;
    expect(at254).toHaveLength(254);
    expect(plainAddress(at254)).toBe(at254);
    expect(plainAddress(`   ${at254}   `)).toBe(at254);
    expect(plainAddress(`a${at254}`)).toBeNull();
  });

  it("checks the address as typed, before lowercasing it", () => {
    // The Kelvin sign lowercases to an ASCII "k". Lowercasing first would
    // let a non-ASCII address through that the website refuses.
    expect("\u212A".toLowerCase()).toBe("k");
    expect(plainAddress("\u212Aate@university.example.edu")).toBeNull();
    expect(plainAddress("Kate@university.example.edu")).toBe("kate@university.example.edu");
  });

  it("answers in canonical form, so the address checked is the address stored and mailed", () => {
    for (const [typed] of PLAIN_ADDRESSES) {
      expect(plainAddress(typed)).toBe(canonicalEmail(typed));
    }
  });
});

describe("canonicalEmail", () => {
  it("trims and lowercases", () => {
    expect(canonicalEmail("  Ada@University.Example.EDU \n")).toBe("ada@university.example.edu");
  });

  it("is only the lookup key: it checks nothing", () => {
    expect(canonicalEmail(" Eve@Example.com,Ada@Example.edu ")).toBe("eve@example.com,ada@example.edu");
    expect(plainAddress(" Eve@Example.com,Ada@Example.edu ")).toBeNull();
  });
});
