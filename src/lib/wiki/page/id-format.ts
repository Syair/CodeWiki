// Crockford base32 page id: 26 characters, excluding I, L, O, and U.
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Pure format check, safe in both browser navigation and Node write paths. */
export function isValidPageId(value: string): boolean {
  return ID_RE.test(value);
}
