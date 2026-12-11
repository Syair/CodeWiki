/**
 * References derived from a Page body's `<Citation>` tags, and the
 * canonical spelling of the paths they and the frontmatter carry. Shared by
 * Direct authoring and spawned generation: a Reference *is* a citation the
 * reader can see, so neither path takes a supplied `references` list. The
 * derivation and the canonicalisation read the tags through one prose view
 * and one attribute reader, so a tag one of them treats as a citation the
 * other cannot skip.
 */

import { stat } from "node:fs/promises";
import { resolveContainedPath, type RepositoryPathResolver } from "@/lib/repository-path";
import { joinPage, splitPage } from "./frontmatter";
import { inlineCode, proseView } from "./body-view";
import { hasExpressionAttr, jsxTags, readTagAttr } from "./jsx-tags";
import { referenceUnitKey, type Reference } from "./schema";

/** A string-literal attribute's value (`name="…"` / `name='…'`), or null. */
function readStringAttr(attrs: string, name: string): string | null {
  const attr = readTagAttr(attrs, name);
  return attr?.literal ? attr.value : null;
}

/**
 * Derive the frontmatter `references:` list from the body's `<Citation>` tags.
 * Citations inside code fences / inline code are ignored — they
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

  for (const tag of jsxTags(proseView(body), "Citation")) {
    const attrs = tag.attrs;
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
 * Generation can leave a symbol ambiguous for Drift to report, but a
 * Citation must name an actual file. Check only the canonical body paths:
 * an Area's file ledger can also contain uncited, code-owned References.
 */
export async function citedFileErrors(body: string, cwd: string): Promise<string[]> {
  if (!body.includes("<Citation")) return [];
  const { references, errors } = deriveReferences(body);
  for (const path of new Set(references.map((ref) => ref.path))) {
    const file = await resolveContainedPath(cwd, path, { lexical: "repository" });
    if (!file.ok && file.reason !== "io-error") {
      errors.push(`"${path}": path escapes the project root.`);
    } else if (!file.ok || !(await stat(file.real).catch(() => null))?.isFile()) {
      errors.push(`"${path}": cited file does not exist or is not an accessible file.`);
    }
  }
  return errors;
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
  for (const span of inlineCode(body)) {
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

type PathCarrier = { path?: unknown };

/** Canonicalize a list of frontmatter References or Capabilities in place. */
async function canonicalizePathCarriers(
  carriers: unknown[],
  resolvePath: RepositoryPathResolver,
): Promise<string[]> {
  const errors: string[] = [];
  for (const carrier of carriers) {
    if (!carrier || typeof carrier !== "object") continue;
    const item = carrier as PathCarrier;
    if (typeof item.path !== "string") continue;
    const resolved = await resolvePath(item.path);
    if (!resolved.ok) {
      errors.push(resolved.error);
    } else {
      item.path = resolved.path;
    }
  }
  return errors;
}

/**
 * Canonicalize the string-literal `path=` values on body Citation tags — the
 * same tags, read the same way, that {@link deriveReferences} derives from.
 */
export async function canonicalizeCitationBody(
  body: string,
  resolvePath: RepositoryPathResolver,
): Promise<{ ok: true; body: string } | { ok: false; errors: string[] }> {
  const replacements: { start: number; end: number; value: string }[] = [];
  const errors: string[] = [];
  for (const tag of jsxTags(proseView(body), "Citation")) {
    // The view keeps offsets, so the attribute text is read from the body.
    const attrs = body.slice(tag.attrsStart, tag.attrsStart + tag.attrs.length);
    const path = readTagAttr(attrs, "path");
    if (!path?.literal) continue;
    const resolved = await resolvePath(path.value);
    if (!resolved.ok) {
      errors.push(resolved.error);
      continue;
    }
    replacements.push({
      start: tag.attrsStart + path.start,
      end: tag.attrsStart + path.end,
      value: resolved.path,
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  let canonical = body;
  for (const replacement of replacements.reverse()) {
    canonical =
      canonical.slice(0, replacement.start) +
      replacement.value +
      canonical.slice(replacement.end);
  }
  return { ok: true, body: canonical };
}

/** Canonicalize frontmatter References/Capabilities and body Citations. */
export async function canonicalizePageReferences(
  source: string,
  resolvePath: RepositoryPathResolver,
): Promise<{ ok: true; source: string } | { ok: false; errors: string[] }> {
  const page = splitPage(source);
  if (!page) return { ok: true, source };
  const errors = [
    ...(await canonicalizePathCarriers(
      Array.isArray(page.data.references) ? page.data.references : [],
      resolvePath,
    )),
    ...(await canonicalizePathCarriers(
      Array.isArray(page.data.capabilities) ? page.data.capabilities : [],
      resolvePath,
    )),
  ];
  const body = await canonicalizeCitationBody(page.body, resolvePath);
  if (!body.ok) {
    errors.push(...body.errors);
    return { ok: false, errors: [...new Set(errors)] };
  }
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, source: joinPage(page.data, body.body) };
}
