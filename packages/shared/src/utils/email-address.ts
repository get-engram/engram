/**
 * One plain email address: the grammar for every address the service stores
 * or asks engram-web to mail.
 *
 * engram-web sends through nodemailer, whose address parser reads
 * `" ( < , : ;` as operators. `<eve@example.com>ada@university.example.edu`
 * mails only eve@example.com, and `eve@example.com,ada@university.example.edu`
 * mails both. A check that reads only the text after the last "@" passes both
 * as a university address. So an address is accepted only when it is one
 * local part, one "@" and a dotted host name, in ASCII, and nothing else.
 *
 * The grammar is the website's, byte for byte: MAX_EMAIL_LENGTH and EMAIL_RE
 * in engram-web src/lib/form-input.ts. Both sides then answer every address
 * the same way. email-address.test.ts pins the expression's source, so a
 * change is a deliberate edit on both sides.
 *
 * Deliberately stricter than RFC 5322: no quoted local parts, comments, IP
 * literals or non-ASCII characters. An internationalised domain works in its
 * xn-- form.
 */

/** RFC 5321 path length. The website's MAX_EMAIL_LENGTH. */
export const MAX_EMAIL_LENGTH = 254;

/** The website's EMAIL_RE, byte for byte. */
export const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * The lookup key for an address: trimmed and lowercased. It checks nothing;
 * plainAddress does that.
 */
export function canonicalEmail(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * `raw` as one plain address in canonical form, or null.
 *
 * Null for anything that is not a string, that is empty or longer than
 * MAX_EMAIL_LENGTH once trimmed, or that EMAIL_RE refuses. Surrounding
 * whitespace and capitals are fine: "  Ada@University.Example.EDU " is
 * "ada@university.example.edu".
 *
 * The expression runs before lowercasing, so a character that lowercases
 * into ASCII is refused, as the website refuses it. The Kelvin sign (U+212A)
 * lowercases to "k".
 */
export function plainAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_LENGTH) return null;
  if (!EMAIL_RE.test(trimmed)) return null;
  return canonicalEmail(trimmed);
}
