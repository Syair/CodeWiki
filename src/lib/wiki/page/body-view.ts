/**
 * What in a Page body is code and what is prose: the one answer every body
 * reader shares — the component gate, Reference derivation and Citation
 * canonicalisation (ADR-0027), CrossLink extraction and rewrites, the heading
 * rail, and the completeness, structure and purpose rules. A `<Citation>`
 * inside example code is an illustration, not a Reference, so each of them
 * must agree on which tags are examples; when they each kept a masker, a tag
 * could be canonicalised by one and skipped by another.
 *
 * Three kinds of code are recognised, in one forward scan:
 *
 * - a **fence**: a line whose first non-blank characters are three backticks
 *   opens it, and the next such line closes it (an unclosed fence runs to the
 *   end). Indentation is allowed, as a fence nests in a list or a component.
 * - a **template literal**: a backtick opening a JSX expression (`{`
 *   followed by a backtick, as `chart={…}` and `code={…}` are written) runs to
 *   the next backtick no backslash escapes. It is JavaScript, not Markdown, so
 *   it may hold blank lines and lines that look like fences.
 * - an **inline code span**: a backtick run closed by the next run of the same
 *   width in the same paragraph (Markdown code-span rules: a blank line or a
 *   fence ends the search, and a run that never closes is literal text). A
 *   backslash-escaped backtick in prose is literal text and opens nothing.
 *
 * Views over that scan keep every offset and line break of the text, so a
 * match in a view is a position in the source.
 */

import { bodyAfterFrontmatter } from "./frontmatter";

export type CodeRegion = {
  /** `[start, end)` in the scanned text, delimiters included. */
  start: number;
  end: number;
  kind: "fence" | "inline" | "template";
  /** The code between the delimiters (an inline span's or literal's content). */
  content: string;
};

const FENCE_LINE = /^[ \t]*```/;

function lineEndAt(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end === -1 ? text.length : end;
}

function isFenceLine(text: string, lineStart: number): boolean {
  return FENCE_LINE.test(text.slice(lineStart, lineEndAt(text, lineStart)));
}

function isBlankLine(text: string, lineStart: number): boolean {
  return text.slice(lineStart, lineEndAt(text, lineStart)).trim() === "";
}

function backslashesBefore(text: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) count += 1;
  return count;
}

function runEnd(text: string, start: number): number {
  let end = start;
  while (text[end] === "`") end += 1;
  return end;
}

/** True when the backtick at `index` opens a template literal in a JSX expression. */
function opensTemplateLiteral(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  return text[i] === "{";
}

/**
 * The end of the template literal opened at `open`, or -1 when it never
 * closes: the next lone backtick no backslash escapes. A longer run cannot be
 * in a literal that compiles, so it is passed over rather than read as the
 * close, which keeps the rest of a malformed Page's body out of the literal.
 */
function templateLiteralEnd(text: string, open: number): number {
  let i = open + 1;
  while (i < text.length) {
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    const end = runEnd(text, i);
    if (end - i === 1 && backslashesBefore(text, i) % 2 === 0) return end;
    i = end;
  }
  return -1;
}

/**
 * The start of the run closing an inline span opened by a run of `width`
 * ending at `from`, or -1 when the paragraph ends first.
 */
function inlineSpanClose(text: string, from: number, width: number): number {
  let i = from;
  while (i < text.length) {
    const char = text[i];
    if (char === "\n") {
      const next = i + 1;
      if (next >= text.length || isBlankLine(text, next) || isFenceLine(text, next)) return -1;
      i = next;
      continue;
    }
    if (char === "`") {
      const end = runEnd(text, i);
      if (end - i === width) return i;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** Every code region of `text`, in order. */
export function codeRegions(text: string): CodeRegion[] {
  const regions: CodeRegion[] = [];
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart && isFenceLine(text, i)) {
      const openEnd = lineEndAt(text, i);
      let close = -1;
      for (let line = openEnd + 1; line < text.length; line = lineEndAt(text, line) + 1) {
        if (isFenceLine(text, line)) {
          close = line;
          break;
        }
      }
      const end = close === -1 ? text.length : lineEndAt(text, close);
      const contentStart = Math.min(openEnd + 1, end);
      regions.push({
        start: i,
        end,
        kind: "fence",
        content: text.slice(contentStart, close === -1 ? end : Math.max(contentStart, close - 1)),
      });
      i = end;
      lineStart = false;
      continue;
    }

    const char = text[i];
    if (char === "\n") {
      lineStart = true;
      i += 1;
      continue;
    }
    lineStart = false;
    if (char !== "`") {
      i += 1;
      continue;
    }

    const openEnd = runEnd(text, i);
    const width = openEnd - i;
    if (backslashesBefore(text, i) % 2 === 1) {
      // `\`` is a literal backtick; the rest of its run is still a run.
      i += 1;
      continue;
    }
    if (width === 1 && opensTemplateLiteral(text, i)) {
      const end = templateLiteralEnd(text, i);
      if (end !== -1) {
        regions.push({ start: i, end, kind: "template", content: text.slice(i + 1, end - 1) });
        i = end;
        continue;
      }
    }
    const close = inlineSpanClose(text, openEnd, width);
    if (close === -1) {
      i = openEnd;
      continue;
    }
    regions.push({ start: i, end: close + width, kind: "inline", content: text.slice(openEnd, close) });
    i = close + width;
  }
  return regions;
}

/**
 * `text` with each code region replaced by `replace(region)` (the region's own
 * text when it returns null), every other byte kept.
 */
export function replaceCode(
  text: string,
  replace: (region: CodeRegion, code: string) => string | null,
): string {
  let out = "";
  let cursor = 0;
  for (const region of codeRegions(text)) {
    const code = text.slice(region.start, region.end);
    out += text.slice(cursor, region.start) + (replace(region, code) ?? code);
    cursor = region.end;
  }
  return out + text.slice(cursor);
}

/** Blank every character but line breaks: offsets and line numbers survive. */
function blank(code: string): string {
  return code.replace(/[^\r\n]/g, " ");
}

/**
 * The prose view: every code region blanked to spaces, line breaks and
 * offsets kept, so a tag found in it sits at the same offset in `text`.
 */
export function proseView(text: string): string {
  return replaceCode(text, (_region, code) => blank(code));
}

/** Apply `fn` to each stretch of prose between code regions; code is kept verbatim. */
export function mapProse(text: string, fn: (prose: string) => string): string {
  let out = "";
  let cursor = 0;
  for (const region of codeRegions(text)) {
    out += fn(text.slice(cursor, region.start)) + text.slice(region.start, region.end);
    cursor = region.end;
  }
  return out + fn(text.slice(cursor));
}

/** The contents of the inline code spans (and template literals) in `text`. */
export function inlineCode(text: string): string[] {
  return codeRegions(text)
    .filter((region) => region.kind !== "fence")
    .map((region) => region.content);
}

/**
 * The prose-only view of a Page source used for JSX-tag scanning: the body
 * after its frontmatter, with code blanked (ADR-0027 — a `<Citation>` inside
 * example code is an illustration, not a Reference).
 */
export function scannableBody(source: string): string {
  return proseView(bodyAfterFrontmatter(source));
}

/**
 * Pair the masked view with its original Markdown lines. The view keeps line
 * breaks, so a heading can be recognized safely in the masked line while its
 * display text retains inline code and emphasis exactly as authored.
 */
export function scannableBodyLines(
  source: string,
): { scanned: string; original: string }[] {
  const body = bodyAfterFrontmatter(source);
  const original = body.split(/\r?\n/);
  return proseView(body)
    .split(/\r?\n/)
    .map((line, index) => ({ scanned: line, original: original[index] ?? line }));
}

/**
 * The shape view the completeness and structure rules read: the body after
 * its frontmatter with each fence collapsed to a `[code block]` line and each
 * inline span to the words `inline code`, so code can neither imitate a
 * heading nor count as a wall of prose, while headings survive.
 */
export function shapeView(source: string): string {
  return replaceCode(bodyAfterFrontmatter(source), (region) =>
    region.kind === "fence" ? "\n[code block]\n" : "inline code",
  );
}
