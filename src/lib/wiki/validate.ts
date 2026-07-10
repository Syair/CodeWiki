import { ALLOWED_JSX_TAGS } from "./schema";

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
  return source.replace(/```[\s\S]*?```/g, "");
}

/**
 * Strip inline code spans (\`...\`) for the same reason as fences.
 */
function stripInlineCode(source: string): string {
  return source.replace(/`[^`\n]*`/g, "");
}

/**
 * The prose-only view of an MDX source used for JSX-tag scanning: frontmatter,
 * fenced code blocks, and inline code spans removed. Shared by the component
 * allowlist gate below and by reference derivation (ADR-0027) — a `<Citation>`
 * inside example code is an illustration, not a Reference.
 */
export function scannableBody(source: string): string {
  return stripInlineCode(stripCodeFences(stripFrontmatter(source)));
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
