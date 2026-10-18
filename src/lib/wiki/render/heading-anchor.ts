/**
 * Stable ids for a page's `##` headings, so the "On this page" rail can be real
 * links (AUD-011) and a heading can be deep-linked.
 *
 * Two callers have to agree on the same id from two different inputs: the rail
 * is built from the *markdown* heading text (`extractH2Headings`), while the
 * rendered `<h2>` only knows its own text content. Stripping inline markdown
 * before slugifying is what makes both land on the same string — a heading like
 * `## The \`wikiDir\` contract` is "The wikiDir contract" either way.
 */

/**
 * A heading's plain text: inline code, emphasis, and link syntax removed, the
 * visible words kept. Deliberately narrow — headings are short and this only has
 * to cover the inline markdown the authoring guide permits, not all of CommonMark.
 */
export function plainHeadingText(markdown: string): string {
  return (
    markdown
      .replace(/`([^`]*)`/g, "$1")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*\*|\*\*|\*)(?=\S)([\s\S]*?\S)\1/g, "$2")
      // Underscores only delimit emphasis at a word boundary, per CommonMark —
      // and it matters here, because a heading about `generated_at_sha` would
      // otherwise come out as "generatedatsha".
      .replace(
        /(?<![\p{L}\p{N}])(___|__|_)(?=\S)([\s\S]*?\S)\1(?![\p{L}\p{N}])/gu,
        "$2",
      )
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * The `id` for a heading, and the fragment that targets it.
 *
 * Two headings with the same words produce the same id, and the anchor then
 * lands on the first — the same place the old text-matching scroll went, so this
 * is not a regression, just not a fix for it either.
 */
export function headingSlug(text: string): string {
  const slug = plainHeadingText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  // A heading of nothing but punctuation would otherwise produce `id=""`, which
  // is invalid and silently unlinkable.
  return slug === "" ? "section" : slug;
}
