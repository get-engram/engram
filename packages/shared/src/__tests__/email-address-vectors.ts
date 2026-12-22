/**
 * Cases for the one address grammar (utils/email-address.ts), the website's
 * EMAIL_RE.
 *
 * engram-web keeps a verbatim copy for src/lib/form-input.test.ts, so both
 * sides answer every case the same way. Change both copies together. This
 * repository is public: only example.com, example.edu (and its subdomains)
 * and example.test.
 *
 * Most refused cases end in a university domain on purpose. Read after the
 * last "@", as the old check did, they pass as academic.
 */

const UNI = "university.example.edu";

/** [as typed, the canonical address]: each is one plain address. */
export const PLAIN_ADDRESSES: ReadonlyArray<readonly [typed: string, canonical: string]> = [
  [`ada@${UNI}`, `ada@${UNI}`],
  ["  Ada.L+notes@CS.University.Example.EDU  ", "ada.l+notes@cs.university.example.edu"],
  [`\tada@${UNI}\r\n`, `ada@${UNI}`],
  ["o'neil@example.edu", "o'neil@example.edu"],
  ["first.last@leomail.example.edu", "first.last@leomail.example.edu"],
  ["x@example.com", "x@example.com"],
  // Every character the local part may hold besides letters and digits.
  ["A!#$%&'*+/=?^_`{|}~-z@example.test", "a!#$%&'*+/=?^_`{|}~-z@example.test"],
  // Dots anywhere in the local part: looser than RFC 5321, and the website's rule.
  ["a..b@example.edu", "a..b@example.edu"],
  ["ada.@example.edu", "ada.@example.edu"],
  // An internationalised domain in its ASCII form.
  ["ada@xn--mnchen-3ya.example.edu", "ada@xn--mnchen-3ya.example.edu"],
  [`ada@${"a".repeat(63)}.example.edu`, `ada@${"a".repeat(63)}.example.edu`],
  // 254 characters, the longest; surrounding whitespace does not count.
  [`${"a".repeat(231)}@${UNI}`, `${"a".repeat(231)}@${UNI}`],
  [`  ${"A".repeat(231)}@${UNI}  `, `${"a".repeat(231)}@${UNI}`],
];

/** [what it is, the input]: none is one plain address. */
export const NOT_PLAIN_ADDRESSES: ReadonlyArray<readonly [what: string, input: unknown]> = [
  ["empty", ""],
  ["only whitespace", " \t "],
  ["no @", UNI],
  ["no local part", `@${UNI}`],
  ["no domain", "ada@"],
  ["a domain of one label", "ada@edu"],
  ["a space inside", `ada l@${UNI}`],
  ["a line break inside", `ada@${UNI}\nBcc: eve@example.com`],
  ["another address in angle brackets first", `<eve@example.com>ada@${UNI}`],
  ["an address in angle brackets", `<ada@${UNI}>`],
  ["a display name", `Ada<ada@${UNI}>`],
  ["a list joined by a comma", `eve@example.com,ada@${UNI}`],
  ["a list joined by a semicolon", `eve@example.com;ada@${UNI}`],
  ["a colon", `eve:ada@${UNI}`],
  ["a quoted local part", `"ada"@${UNI}`],
  ["a quoted @", `"eve@example.com"@${UNI}`],
  ["a comment", `ada(eve@example.com)@${UNI}`],
  ["a comment after the domain", `ada@${UNI}(note)`],
  ["a second @", `weird@name@${UNI}`],
  ["a trailing dot", `ada@${UNI}.`],
  ["a leading dot in the domain", `ada@.${UNI}`],
  ["two dots in a row in the domain", "ada@university..example.edu"],
  ["a hyphen at the edge of a label", "ada@-university.example.edu"],
  ["an underscore in the domain", "ada@uni_versity.example.edu"],
  ["a label of 64 characters", `ada@${"a".repeat(64)}.example.edu`],
  ["an IPv4 literal", "ada@[192.0.2.1]"],
  ["an IPv6 literal", "ada@[IPv6:2001:db8::1]"],
  ["non-ASCII in the local part", `adä@${UNI}`],
  ["non-ASCII in the domain", "ada@universität.example.edu"],
  ["a Cyrillic look-alike letter", `\u0430da@${UNI}`],
  ["a full-width @", `ada\uFF20${UNI}`],
  ["a zero-width space, which trimming keeps", `ada@${UNI}\u200B`],
  ["a sign that lowercases into ASCII (Kelvin, U+212A)", `\u212Aate@${UNI}`],
  ["255 characters", `${"a".repeat(232)}@${UNI}`],
  ["undefined", undefined],
  ["null", null],
  ["a number", 42],
  ["a boolean", true],
  ["an array holding one address", [`ada@${UNI}`]],
  ["an object", { email: `ada@${UNI}` }],
  ["a String object", new String(`ada@${UNI}`)],
];
