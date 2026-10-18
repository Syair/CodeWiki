/**
 * Split a search passage into matched and unmatched runs so the palette can
 * emphasize what the reader typed.
 *
 * Kept out of the server-side matcher (`body-search.ts`) on purpose: that
 * module reaches for `node:` builtins and can never be imported by a client
 * component. Re-finding the tokens here costs nothing — a passage is a couple
 * of hundred characters — and keeps the wire payload plain text rather than a
 * range encoding both sides would have to agree on.
 */

import { foldCase } from "@/lib/wiki/render/text-fold";

export type HighlightPart = { text: string; match: boolean };

type Range = { start: number; end: number };

/**
 * The matched runs of `text`, merged where tokens overlap or abut, in order.
 * Matching is case-insensitive and literal — the same rule the matcher used to
 * produce the passage, so what is emphasized is what actually scored.
 *
 * Both sides are folded through {@link foldCase} rather than `toLowerCase`,
 * because these offsets are used to slice the *original* string: a character
 * that lowercases to more code units than it started with would shift every
 * range after it onto the wrong text.
 */
function matchedRanges(text: string, tokens: readonly string[]): Range[] {
  const haystack = foldCase(text);
  const found: Range[] = [];
  for (const raw of tokens) {
    const token = foldCase(raw);
    if (!token) continue;
    let from = 0;
    for (;;) {
      const at = haystack.indexOf(token, from);
      if (at === -1) break;
      found.push({ start: at, end: at + token.length });
      from = at + token.length;
    }
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: Range[] = [];
  for (const range of found) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function highlightParts(
  text: string,
  tokens: readonly string[],
): HighlightPart[] {
  const ranges = matchedRanges(text, tokens);
  if (ranges.length === 0) return [{ text, match: false }];

  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push({ text: text.slice(cursor, range.start), match: false });
    }
    parts.push({ text: text.slice(range.start, range.end), match: true });
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), match: false });
  }
  return parts;
}
