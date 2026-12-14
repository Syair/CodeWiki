/**
 * Length-preserving case folding, shared by the server-side prose matcher
 * (`body-search.ts`) and the client-side match highlighter
 * (`components/wiki/highlight.ts`).
 *
 * Both sides find matches in a folded copy of a string and then slice the
 * *original* at those offsets. `String.prototype.toLowerCase` breaks that:
 * a handful of characters lowercase to more code units than they started with
 * (U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE becomes two), and every offset
 * after one of them is shifted — so the highlighted run, and the passage
 * window around it, silently slide off the actual match.
 *
 * Folding one character at a time and keeping any that would change length
 * costs those rare characters their case-insensitivity, which is the right
 * trade: a missed case-insensitive match is invisible, a shifted offset
 * corrupts what the reader is shown.
 *
 * It lives here, in a module with no `node:` imports, because the two callers
 * sit on opposite sides of the server/client boundary and must not disagree.
 */
export function foldCase(text: string): string {
  // ASCII has neither length-changing nor context-sensitive lowercasing.
  if (/^\p{ASCII}*$/u.test(text)) return text.toLowerCase();
  let out = "";
  for (const character of text) {
    const lower = character.toLowerCase();
    out += lower.length === character.length ? lower : character;
  }
  return out;
}

/** Equality key for whole labels and questions. Its offsets need not match the source. */
export function normalizedText(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
}
