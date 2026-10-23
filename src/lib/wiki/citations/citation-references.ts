/**
 * References derived from a Page body's `<Citation>` tags (ADR-0027). Shared
 * by Direct authoring and spawned generation: a Reference *is* a citation the
 * reader can see, so neither path takes a supplied `references` list.
 */

import { resolveContainedPath, type RepositoryPathResolver } from "@/lib/repository-path";
import { referenceUnitKey, type Reference } from "@/lib/wiki/page/schema";
import { inlineCodeSpans, scannableBody } from "@/lib/wiki/render/validate";

/** Read one string-literal attribute off a JSX tag's attribute region. */
function readStringAttr(attrs: string, name: string): string | null {
  const m = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
  ).exec(attrs);
  if (!m) return null;
  return m[1] ?? m[2] ?? null;
}

/** True when the attribute is present as a `{...}` JSX expression. */
function hasExpressionAttr(attrs: string, name: string): boolean {
  return new RegExp(`(?:^|\\s)${name}\\s*=\\s*\\{`).test(attrs);
}

/**
 * Derive the frontmatter `references:` list from the body's `<Citation>` tags
 * (ADR-0027). Citations inside code fences / inline code are ignored — they
 * are examples, not References. Returns the parse-level errors alongside the
 * derived list; resolution against the codebase happens separately.
 */
export function deriveReferences(body: string): {
  references: Reference[];
  errors: string[];
} {
  const errors: string[] = [];
  const seen = new Set<string>();
  const references: Reference[] = [];

  const scannable = scannableBody(body);
  for (const tag of scannable.matchAll(/<Citation\b([\s\S]*?)\/?>/g)) {
    const attrs = tag[1] ?? "";
    const excerpt = `<Citation${attrs.trim() ? " " + attrs.trim().split(/\s+/)[0] : ""}…>`;

    const path = readStringAttr(attrs, "path");
    if (!path) {
      errors.push(
        hasExpressionAttr(attrs, "path")
          ? `${excerpt}: "path" must be a string literal (e.g. path="src/auth/login.ts"), not a JSX expression.`
          : `${excerpt}: missing required "path" attribute.`,
      );
      continue;
    }

    const symbol = readStringAttr(attrs, "symbol");
    if (!symbol && hasExpressionAttr(attrs, "symbol")) {
      errors.push(
        `<Citation path="${path}">: "symbol" must be a string literal, not a JSX expression.`,
      );
      continue;
    }

    const linesMatch =
      /(?:^|\s)lines\s*=\s*\{\s*\[\s*(\d+)\s*,\s*(\d+)\s*\]\s*\}/.exec(attrs);
    const lines: [number, number] | null = linesMatch
      ? [Number(linesMatch[1]), Number(linesMatch[2])]
      : null;
    if (!lines && /(?:^|\s)lines\s*=/.test(attrs)) {
      errors.push(
        `<Citation path="${path}">: "lines" must be a two-number array expression (e.g. lines={[12, 40]}).`,
      );
      continue;
    }

    if (symbol && lines) {
      errors.push(
        `<Citation path="${path}">: cite either a symbol or a line range, not both — a Reference is symbol-anchored or a lines fallback.`,
      );
      continue;
    }

    const ref: Reference = symbol
      ? { kind: "symbol", path, symbol }
      : lines
        ? { kind: "lines", path, lines }
        : { kind: "file", path };

    const key = referenceUnitKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(ref);
  }

  return { references, errors };
}

/**
 * Reject Citation tags wrapped in inline code whose path names a real
 * repository file. Derivation skips inline code (above), so such a tag renders
 * as literal code and records no Reference: the Page silently cites less than
 * its prose claims, and Coverage, Drift and Lag never see it. Generation Agents
 * make exactly this slip, copying the backticked examples a prompt shows.
 *
 * Only a span holding one whole tag counts, and only when its path exists in
 * the source root: a tag about syntax (`path="..."`, an invented file) stays a
 * legitimate inline example, while a real file is what a citation, not an
 * example, points at. The resolver canonicalizes spelling (case, separators)
 * but accepts missing paths, so existence is checked on its result. It is only
 * requested when such a span exists.
 */
export async function codeWrappedCitationErrors(
  body: string,
  cwd: string,
  getResolver: () => Promise<RepositoryPathResolver>,
): Promise<string[]> {
  const wrapped = new Map<string, string>();
  for (const span of inlineCodeSpans(body)) {
    const tag = span.trim();
    if (!/^<Citation\b[^<>]*\/>$/.test(tag)) continue;
    const path = readStringAttr(tag.slice("<Citation".length, -2), "path");
    if (path) wrapped.set(tag, path);
  }
  if (wrapped.size === 0) return [];

  const resolve = await getResolver();
  const errors: string[] = [];
  for (const [tag, path] of wrapped) {
    const canonical = await resolve(path);
    if (!canonical.ok) continue;
    if (!(await resolveContainedPath(cwd, canonical.path, { lexical: "repository" })).ok) continue;
    errors.push(
      `\`${tag}\` is wrapped in backticks, so it renders as code and cites nothing. ` +
        `Remove the backticks to cite ${path} (a syntax example belongs in a fenced code block).`,
    );
  }
  return errors;
}
