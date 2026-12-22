import { describe, it, expect } from "vitest";
import { isAcademicEmail, emailDomain } from "../academic-domains.js";
import { NOT_PLAIN_ADDRESSES, PLAIN_ADDRESSES } from "./email-address-vectors.js";

describe("emailDomain", () => {
  it("extracts and lowercases", () => {
    expect(emailDomain("First.Last@LeoMail.TAMUC.edu")).toBe("leomail.tamuc.edu");
    expect(emailDomain("  ada@University.Example.EDU ")).toBe("university.example.edu");
  });
  it("rejects malformed addresses", () => {
    for (const bad of ["", "nope", "@x.edu", "a@", "a@b", "a b@c.edu"]) {
      expect(emailDomain(bad), bad).toBeNull();
    }
  });
  it("rejects a second @ instead of reading the domain after the last one", () => {
    // It used to answer "university.example.edu" here, and the whole string
    // was then stored and mailed.
    expect(emailDomain("weird@name@university.example.edu")).toBeNull();
    expect(isAcademicEmail("weird@name@university.example.edu")).toBe(false);
  });
  it("reads the domain of every plain address", () => {
    for (const [typed, canonical] of PLAIN_ADDRESSES) {
      expect(emailDomain(typed), typed).toBe(canonical.slice(canonical.indexOf("@") + 1));
    }
  });
});

describe("emailDomain and isAcademicEmail refuse every input that is not one plain address", () => {
  it.each(NOT_PLAIN_ADDRESSES)("%s", (_what, input) => {
    expect(emailDomain(input)).toBeNull();
    expect(isAcademicEmail(input)).toBe(false);
  });

  it("include the shapes the old rule read as a university address", () => {
    // emailDomain used to answer with whatever followed the last "@".
    const afterLastAt = (s: string) => s.slice(s.lastIndexOf("@") + 1);
    const readAsUniversity = NOT_PLAIN_ADDRESSES.filter(
      ([, input]) => typeof input === "string" && afterLastAt(input) === "university.example.edu",
    ).map(([what]) => what);
    expect(readAsUniversity).toEqual(
      expect.arrayContaining([
        "another address in angle brackets first",
        "a list joined by a comma",
        "a list joined by a semicolon",
        "a quoted @",
        "a comment",
        "a second @",
        "non-ASCII in the local part",
        "255 characters",
      ]),
    );
  });
});

describe("isAcademicEmail", () => {
  it("accepts the subdomain that prompted this feature", () => {
    // A flat allowlist would likely have missed this subdomain.
    expect(isAcademicEmail("student@leomail.tamuc.edu")).toBe(true);
  });

  it("accepts .edu at any subdomain depth", () => {
    for (const e of [
      "a@mit.edu",
      "a@cs.stanford.edu",
      "a@mail.student.berkeley.edu",
    ]) {
      expect(isAcademicEmail(e), e).toBe(true);
    }
  });

  it("accepts ac.<cc> and edu.<cc> internationally", () => {
    for (const e of [
      "a@ox.ac.uk",
      "a@cs.ox.ac.uk",
      "a@u-tokyo.ac.jp",
      "a@snu.ac.kr",
      "a@unimelb.edu.au",
      "a@tsinghua.edu.cn",
      "a@usp.edu.br",
      "a@nus.edu.sg",
      "a@boun.edu.tr",
    ]) {
      expect(isAcademicEmail(e), e).toBe(true);
    }
  });

  it("accepts listed institutions on ordinary national TLDs, and their subdomains", () => {
    expect(isAcademicEmail("a@ethz.ch")).toBe(true);
    expect(isAcademicEmail("a@mail.ethz.ch")).toBe(true);
    expect(isAcademicEmail("a@tum.de")).toBe(true);
  });

  it("rejects consumer mail", () => {
    for (const e of [
      "a@gmail.com",
      "a@outlook.com",
      "a@proton.me",
      "a@company.co.uk",
      "a@getengram.app",
    ]) {
      expect(isAcademicEmail(e), e).toBe(false);
    }
  });

  it("rejects K-12 and schools — this is higher-ed pricing", () => {
    expect(isAcademicEmail("a@someschool.sch.uk")).toBe(false);
    expect(isAcademicEmail("a@district.k12.ca")).toBe(false);
  });

  it("is not fooled by a lookalike domain that merely contains the pattern", () => {
    // The guard is suffix-based, so these must NOT pass.
    for (const e of [
      "a@edu.com",
      "a@notedu.org",
      "a@myedu.co",
      "a@ac.uk.evil.com",
      "a@mit.edu.attacker.net",
    ]) {
      expect(isAcademicEmail(e), e).toBe(false);
    }
  });
});
