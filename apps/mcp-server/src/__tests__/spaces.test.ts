import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONVERSATION_MODIFY_REFUSAL } from "@getengram/shared";
import { canAccessConversation, canModifyConversation, parseVisibility } from "../services/spaces.js";
import type { AuthContext } from "../types.js";

const seatAuth = (seatId: string | null): AuthContext => ({
  organizationId: "org_1",
  apiKeyId: "key_1",
  tier: "team",
  scopes: ["read", "write", "search", "delete"],
  seatId,
});

describe("canAccessConversation (engram#264)", () => {
  it("shared conversations are visible to everyone", () => {
    expect(canAccessConversation(seatAuth("seat_a"), { visibility: "shared", seat_id: "seat_b" })).toBe(true);
    expect(canAccessConversation(seatAuth(null), { visibility: "shared", seat_id: "seat_b" })).toBe(true);
  });

  it("legacy rows without visibility behave as shared", () => {
    expect(canAccessConversation(seatAuth("seat_a"), {})).toBe(true);
    expect(canAccessConversation(seatAuth("seat_a"), { visibility: null })).toBe(true);
  });

  it("private conversations are only visible to their seat", () => {
    expect(canAccessConversation(seatAuth("seat_a"), { visibility: "private", seat_id: "seat_a" })).toBe(true);
    expect(canAccessConversation(seatAuth("seat_b"), { visibility: "private", seat_id: "seat_a" })).toBe(false);
    expect(canAccessConversation(seatAuth(null), { visibility: "private", seat_id: "seat_a" })).toBe(false);
  });

  it("owner-key private conversations (seat null) are private to owner keys", () => {
    expect(canAccessConversation(seatAuth(null), { visibility: "private", seat_id: null })).toBe(true);
    expect(canAccessConversation(seatAuth("seat_a"), { visibility: "private", seat_id: null })).toBe(false);
  });

  it("admin bypasses", () => {
    const admin = { ...seatAuth(null), isAdmin: true };
    expect(canAccessConversation(admin, { visibility: "private", seat_id: "seat_a" })).toBe(true);
  });
});

describe("canModifyConversation: the seat that started it, and the owner", () => {
  const owner = seatAuth(null);
  const memberA = seatAuth("seat_a");
  const memberB = seatAuth("seat_b");

  it("the owner changes any conversation it can see, a member's included", () => {
    for (const conv of [
      { visibility: "shared", seat_id: null },
      { visibility: "private", seat_id: null },
      { visibility: "shared", seat_id: "seat_a" },
      {},
    ]) {
      expect(canModifyConversation(owner, conv)).toBe(true);
    }
    // An OAuth connection carries no seat at all: it is the owner's.
    const { seatId: _none, ...connector } = owner;
    expect(canModifyConversation(connector, { visibility: "shared", seat_id: "seat_a" })).toBe(true);
  });

  it("a member changes the conversations their seat started, shared or private", () => {
    expect(canModifyConversation(memberA, { visibility: "shared", seat_id: "seat_a" })).toBe(true);
    expect(canModifyConversation(memberA, { visibility: "private", seat_id: "seat_a" })).toBe(true);
  });

  it("a member can't change the owner's conversations, the default Memory included, or another member's", () => {
    expect(canModifyConversation(memberA, { visibility: "shared", seat_id: null })).toBe(false);
    expect(canModifyConversation(memberA, { visibility: "shared", seat_id: "seat_b" })).toBe(false);
    // Rows from before spaces: no visibility, no seat. The owner's.
    expect(canModifyConversation(memberA, {})).toBe(false);
    expect(canModifyConversation(memberB, { visibility: null, seat_id: "seat_a" })).toBe(false);
  });

  it("nobody changes what they can't see", () => {
    expect(canModifyConversation(memberB, { visibility: "private", seat_id: "seat_a" })).toBe(false);
    expect(canModifyConversation(owner, { visibility: "private", seat_id: "seat_a" })).toBe(false);
    expect(canModifyConversation(memberA, { visibility: "private", seat_id: null })).toBe(false);
  });

  it("the operator may; a seat whose role is admin is a member here", () => {
    const operator = { ...seatAuth(null), isAdmin: true };
    expect(canModifyConversation(operator, { visibility: "private", seat_id: "seat_a" })).toBe(true);
    expect(canModifyConversation({ ...operator, seatId: "seat_b" }, { visibility: "shared", seat_id: "seat_a" })).toBe(
      true,
    );
    // AuthContext has no role: an admin seat's key is any member's.
    const adminSeat = seatAuth("seat_admin");
    expect(canModifyConversation(adminSeat, { visibility: "shared", seat_id: null })).toBe(false);
    expect(canModifyConversation(adminSeat, { visibility: "shared", seat_id: "seat_a" })).toBe(false);
    expect(canModifyConversation(adminSeat, { visibility: "shared", seat_id: "seat_admin" })).toBe(true);
  });
});

describe("CONVERSATION_MODIFY_REFUSAL", () => {
  it("is the JSON the CLI's tests pin, so installed daemons read it as they are tested to", () => {
    const pinned = readFileSync(
      resolve(__dirname, "../../../cli/src/__tests__/fixtures/not-conversation-creator.json"),
      "utf-8",
    ).trim();
    expect(JSON.stringify(CONVERSATION_MODIFY_REFUSAL)).toBe(pinned);
  });

  it("says nothing a daemon or a person reads as a rejected key, billing or a rate limit", () => {
    const text = JSON.stringify(CONVERSATION_MODIFY_REFUSAL);
    expect(text).not.toMatch(/forbidden|unauthori[sz]ed|authenticat|api key|billing|rate.?limit|too many|quota|limit_exceeded|storage_full/i);
    expect(text).not.toMatch(/\b(?:401|402|403|413|429|5\d\d)\b/);
    // CLI 0.6 and earlier read "rate" anywhere, even inside a word, as a
    // rate limit, and any of these digits as a status.
    expect(text).not.toMatch(/rate/i);
    expect(text).not.toMatch(/401|402|403|429/);
  });
});

describe("parseVisibility", () => {
  it("accepts only valid values", () => {
    expect(parseVisibility("shared")).toBe("shared");
    expect(parseVisibility("private")).toBe("private");
    expect(parseVisibility("public")).toBeUndefined();
    expect(parseVisibility(undefined)).toBeUndefined();
  });
});
