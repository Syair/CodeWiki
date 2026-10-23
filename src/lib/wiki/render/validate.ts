import { ALLOWED_JSX_TAGS } from "@/lib/wiki/page/schema";

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

/**
 * Strip the YAML frontmatter block from an MDX source so JSX scanning doesn't
 * find tag-like substrings inside it.
 */
function stripFrontmatter(source: string): string {
  if (!source.startsWith("---")) return source;
  const end = source.indexOf("\n---", 3);
  if (end === -1) return source;
  const after = source.indexOf("\n", end + 4);
  return after === -1 ? "" : source.slice(after + 1);
}

/**
 * Strip fenced code blocks (``` ... ```) so JSX scanning doesn't trip on
 * \<TagName\> sequences appearing inside example code.
 */
function stripCodeFences(source: string): string {
  // Keep line boundaries so consumers that need to reconcile the masked scan
  // with original Markdown lines (the heading/search index) retain positions.
  return source.replace(/```[\s\S]*?```/g, (fence) => fence.replace(/[^\n]/g, ""));
}

/** One backtick-delimited span: `[start, end)` covers the delimiters too. */
type BacktickSpan = { start: number; end: number; content: string };

/**
 * Find backtick-delimited spans. This covers ordinary inline code as well as
 * multiline template literals used for CodeEmbed source and Mermaid charts.
 * Backtick runs must close with a run of the same width, matching Markdown
 * code-span behavior; escaped single backticks remain part of a JavaScript
 * template literal. An unclosed run is literal text, not a span.
 */
function backtickSpans(source: string): BacktickSpan[] {
  const spans: BacktickSpan[] = [];
  let cursor = 0;

  while (cursor < source.length) {
    const opening = source.indexOf("`", cursor);
    if (opening === -1) break;

    let openingEnd = opening + 1;
    while (source[openingEnd] === "`") openingEnd += 1;
    const width = openingEnd - opening;

    let searchFrom = openingEnd;
    let closing = -1;
    let closingEnd = -1;
    while (searchFrom < source.length) {
      const candidate = source.indexOf("`", searchFrom);
      if (candidate === -1) break;

      let candidateEnd = candidate + 1;
      while (source[candidateEnd] === "`") candidateEnd += 1;

      let precedingBackslashes = 0;
      for (let i = candidate - 1; i >= 0 && source[i] === "\\"; i -= 1) {
        precedingBackslashes += 1;
      }
      const escapedSingleBacktick =
        width === 1 && precedingBackslashes % 2 === 1;

      if (candidateEnd - candidate === width && !escapedSingleBacktick) {
        closing = candidate;
        closingEnd = candidateEnd;
        break;
      }
      searchFrom = candidateEnd;
    }

    if (closing === -1) {
      cursor = openingEnd;
      continue;
    }

    spans.push({ start: opening, end: closingEnd, content: source.slice(openingEnd, closing) });
    cursor = closingEnd;
  }

  return spans;
}

/** Strip backtick-delimited spans for the same reason as fences. */
function stripBacktickSpans(source: string): string {
  let result = "";
  let cursor = 0;
  for (const span of backtickSpans(source)) {
    // Preserve line boundaries so removing code cannot join surrounding tags.
    result += source.slice(cursor, span.start) +
      source.slice(span.start, span.end).replace(/[^\n]/g, "");
    cursor = span.end;
  }
  return result + source.slice(cursor);
}

/**
 * The contents of the backtick spans in an MDX source's prose — frontmatter and
 * fenced code blocks excluded, so an example inside a fence is never reported.
 * The complement of `scannableBody`: what that view hides as code.
 */
export function inlineCodeSpans(source: string): string[] {
  return backtickSpans(stripCodeFences(stripFrontmatter(source))).map((span) => span.content);
}

/**
 * The prose-only view of an MDX source used for JSX-tag scanning: frontmatter,
 * fenced code blocks, and inline code spans removed. Shared by the component
 * allowlist gate below and by reference derivation (ADR-0027) — a `<Citation>`
 * inside example code is an illustration, not a Reference.
 */
export function scannableBody(source: string): string {
  return stripBacktickSpans(stripCodeFences(stripFrontmatter(source)));
}

/**
 * Pair the masked validation view with its original Markdown lines. The scan
 * keeps newlines when removing fences/template literals, so a heading can be
 * recognized safely in the same view while its display text retains inline
 * code/emphasis exactly as authored.
 */
export function scannableBodyLines(
  source: string,
): { scanned: string; original: string }[] {
  const original = stripFrontmatter(source).split(/\r?\n/);
  const scanned = scannableBody(source).split(/\r?\n/);
  return scanned.map((line, index) => ({
    scanned: line,
    original: original[index] ?? line,
  }));
}

/**
 * Walk the MDX body for PascalCase JSX tag names and verify each is in the
 * locked component allowlist. This is the post-validation gate from ADR-0007.
 *
 * Implementation note: this is regex-based scanning, not AST parsing. False
 * positives could happen inside JSX expressions containing string literals
 * that look like tags; we accept that — strip-fences + strip-inline-code
 * handles the common cases and the cost of a false positive is a single
 * validation retry, not a wrong page.
 */
export function validateComponents(source: string): ValidationResult {
  const body = scannableBody(source);

  const tagPattern = /<([A-Z][A-Za-z0-9]*)\b/g;
  const found = new Set<string>();
  for (const match of body.matchAll(tagPattern)) {
    found.add(match[1]);
  }

  const disallowed = [...found].filter((name) => !ALLOWED_JSX_TAGS.has(name));
  if (disallowed.length === 0) return { ok: true };

  return {
    ok: false,
    errors: disallowed.map(
      (name) =>
        `Disallowed component "<${name}>". Allowed: ${[...ALLOWED_JSX_TAGS].sort().join(", ")}.`,
    ),
  };
}
