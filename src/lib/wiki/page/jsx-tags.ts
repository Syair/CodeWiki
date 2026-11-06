/**
 * Reading the MDX vocabulary's tags (ADR-0004) out of a Page body as text:
 * where each `<Citation>` or `<CrossLink>` opening tag sits, and what one of
 * its attributes says. One reader, so derivation, canonicalisation and the
 * CrossLink rewrites accept the same spellings — when each kept its own, a
 * `path="it's.ts"` was derived by one and skipped by another.
 *
 * Scan a {@link proseView} (`body-view.ts`) so tags inside code are skipped;
 * offsets returned here are offsets into the scanned text, which the view
 * keeps equal to the source's.
 */

/** One opening (or self-closing) tag: `[start, end)` and its attribute text. */
export type JsxTag = {
  start: number;
  end: number;
  /** The text between the name and the closing `>` / `/>`. */
  attrs: string;
  /** Offset of `attrs` in the scanned text. */
  attrsStart: number;
};

/** Every opening `<name …>` / `<name … />` tag in `text`, in order. */
export function jsxTags(text: string, name: string): JsxTag[] {
  const pattern = new RegExp(`<${name}\\b([^>]*?)\\/?>`, "g");
  return [...text.matchAll(pattern)].map((match) => {
    const start = match.index ?? 0;
    return {
      start,
      end: start + match[0].length,
      attrs: match[1] ?? "",
      attrsStart: start + 1 + name.length,
    };
  });
}

/**
 * One attribute's string value. `literal` is true for a plain string
 * attribute (`name="…"` or `name='…'`) and false for a string literal in a JSX
 * expression (`name={"…"}`). `value` spans `[start, end)` of the attribute
 * text, and the whole `name=…` spans `[attrStart, attrEnd)`.
 */
export type TagAttr = {
  value: string;
  literal: boolean;
  start: number;
  end: number;
  attrStart: number;
  attrEnd: number;
};

/** Read `name`'s string value off a tag's attribute text, or null when absent. */
export function readTagAttr(attrs: string, name: string): TagAttr | null {
  const match = new RegExp(
    `(?:^|\\s)(${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:"([^"]*)"|'([^']*)')\\s*\\}))`,
    "d",
  ).exec(attrs);
  if (!match?.indices) return null;
  const group = [2, 3, 4, 5].find((index) => match[index] !== undefined)!;
  const [start, end] = match.indices[group]!;
  const [attrStart, attrEnd] = match.indices[1]!;
  return { value: match[group], literal: group < 4, start, end, attrStart, attrEnd };
}

/** True when `name` is present as a `{…}` JSX expression. */
export function hasExpressionAttr(attrs: string, name: string): boolean {
  return new RegExp(`(?:^|\\s)${name}\\s*=\\s*\\{`).test(attrs);
}
