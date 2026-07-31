import type { ValidationResult } from "./validate";

/**
 * Structural shape checks — does the page's prose carry enough sectioning to
 * be *scanned*, not just read? Distinct from `page-completeness`, which asks
 * whether the author finished what they started; this asks whether what they
 * finished is navigable.
 *
 * Both rules exist because the prompt alone did not hold. CONTENT_GUIDANCE has
 * asked for short paragraphs and `##` sectioning since it was written, and
 * pages still shipped as one continuous essay under a single heading — the
 * reader then gets no anchors, a one-entry "On this page" rail, and paragraphs
 * long enough that the eye loses its place. Making it a generation gate
 * (ADR-0007) means a page that drifts back into that shape rides the existing
 * single retry instead of reaching disk.
 *
 * Thresholds are deliberately loose, set from the corpus rather than from
 * taste: at the time of writing the median page's longest paragraph was ~500
 * characters and its longest unsectioned stretch ~800, so these limits sit
 * near the 95th percentile and fire on genuine walls, not on ordinary prose.
 */

/** A single paragraph longer than this reads as a wall rather than a thought. */
export const MAX_PARAGRAPH_CHARS = 700;

/**
 * Prose between two headings, beyond which a reader has nothing to navigate
 * by. A page with no headings at all is one stretch, so this subsumes the
 * "no sectioning whatsoever" case without a separate rule.
 */
export const MAX_UNSECTIONED_CHARS = 1600;

function stripFrontmatter(source: string): string {
  if (!source.startsWith("---")) return source;
  const end = source.indexOf("\n---", 3);
  if (end === -1) return source;
  const after = source.indexOf("\n", end + 4);
  return after === -1 ? "" : source.slice(after + 1);
}

/**
 * The prose-only view. Code fences and inline spans collapse to placeholders
 * (a long code sample is not a wall of text), and headings survive because
 * they are the delimiters the second rule counts between.
 */
function structureView(source: string): string {
  return stripFrontmatter(source)
    .replace(/```[\s\S]*?```/g, "\n[code block]\n")
    .replace(/`[^`\n]*`/g, "inline code");
}

/**
 * Split a block into paragraphs of running prose, dropping everything a
 * reader navigates by structure rather than by sentence: headings, list items,
 * table rows, blockquotes and JSX blocks. Inline JSX (`<Citation>` mid
 * sentence) is stripped from the text but the paragraph is kept — a sentence
 * carrying six citations is exactly the case worth measuring.
 */
export function proseParagraphs(block: string): string[] {
  return block
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => {
      if (!p) return false;
      if (p === "[code block]") return false;
      if (/^[#>|]/.test(p)) return false;
      if (/^[-*+]\s/.test(p) || /^\d+\.\s/.test(p)) return false;
      if (/^</.test(p)) return false;
      return true;
    })
    .map((p) => p.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function firstWords(text: string, count = 8): string {
  const words = text.split(" ").slice(0, count).join(" ");
  return words.length < text.length ? `${words}…` : words;
}

/**
 * Run both structural rules. Errors name the offending passage by its opening
 * words and state the fix, because they are fed verbatim into the retry prompt
 * (ADR-0007) and the reformat prompt — an error the agent can't locate is an
 * error it can't act on.
 */
export function validatePageStructure(source: string): ValidationResult {
  const body = structureView(source);
  const errors: string[] = [];

  for (const paragraph of proseParagraphs(body)) {
    if (paragraph.length <= MAX_PARAGRAPH_CHARS) continue;
    errors.push(
      `Paragraph starting "${firstWords(paragraph)}" runs ${paragraph.length} characters — split it into 2–4 sentence paragraphs (limit ${MAX_PARAGRAPH_CHARS}).`,
    );
  }

  // Headings delimit the stretches; the text before the first heading is a
  // stretch too, which is where a single-heading page accumulates its wall.
  const stretches = body.split(/^#{2,6}\s+.*$/m);
  for (const stretch of stretches) {
    const length = proseParagraphs(stretch).reduce(
      (total, paragraph) => total + paragraph.length,
      0,
    );
    if (length <= MAX_UNSECTIONED_CHARS) continue;
    const opening = proseParagraphs(stretch)[0] ?? "";
    errors.push(
      `${length} characters of prose run without a heading, starting "${firstWords(opening)}" — break the passage up with \`##\` sections (limit ${MAX_UNSECTIONED_CHARS}). Bold run-in labels are not headings: they give the reader no anchor and no entry in the page rail.`,
    );
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
