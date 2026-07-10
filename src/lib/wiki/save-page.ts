/**
 * Direct authoring (ADR-0027): the Live endpoint's write operation.
 *
 * The calling agent authors the page content itself — `{title, type,
 * parentId?, body}` — and this module validates, stamps, and integrates it.
 * The ownership boundary is the input shape: the caller supplies what it
 * knows; CodeWiki alone stamps what it must assert as truth (page id, slug,
 * provenance `direct`, `generated_at_sha`, drift hashes — captured at write
 * time, never taken from the caller).
 *
 * References are never supplied: they are **derived** from the body's
 * `<Citation>` tags, killing the body/frontmatter coherence bug class — a
 * Reference is a citation the reader can see. Validation is strict, so a
 * direct-authored page is **born Fresh by construction**: every derived
 * symbol must resolve via tree-sitter, every line range must be in-bounds,
 * every cited file must exist — else the save is rejected with per-reference
 * errors as a branchable `status: "invalid"` (the caller fixes and resubmits;
 * ADR-0020 result convention).
 *
 * The write runs under the global expand lock (one writer per `.codewiki/`),
 * but the generation *budget* does not apply — nothing is spawned here, and a
 * page-spamming agent is caught by the Review queue, not a rate limiter.
 */

import type { GitPort } from "@/lib/git";
import { systemGit } from "@/lib/git";
import { captureReferenceHashes } from "@/lib/drift";
import { langForPath, defaultSymbolResolver } from "@/lib/drift/treesitter";
import { readProjectFile, sliceLines } from "@/lib/drift/read-source";
import { bindCrossLinkIds } from "./crosslinks";
import { joinPage } from "@/lib/drift/frontmatter";
import { withExpandLock } from "./expand-lock";
import { newPageId } from "./id";
import {
  loadOrBuildRoutingMap,
  writeRoutingMap,
  type RoutingMap,
} from "./routing-map";
import { PAGE_TYPES, type PageType, type Reference } from "./schema";
import { validateTitle } from "./title-rule";
import { scannableBody, validateComponents } from "./validate";
import { PageExistsError, resolveSlug, writePage } from "./write";

/** Environment failures the MCP layer surfaces as caller-facing errors. */
export class SavePageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SavePageError";
  }
}

export type SavePageInput = {
  title: string;
  type: PageType;
  /** Forest parent's page id. Omit for a root. Create-only (ADR-0027). */
  parentId?: string | null;
  /** The MDX body, WITHOUT frontmatter — CodeWiki assembles the file. */
  body: string;
};

export type SavedPageRef = { id: string; slug: string; title: string; url: string };

export type SavePageOutcome =
  | { status: "created"; page: SavedPageRef }
  | { status: "invalid"; errors: string[] }
  | { status: "busy" };

export type SavePageOptions = {
  /** Source root: where references are resolved and hashed. */
  cwd: string;
  /** Wiki output dir: lock, routing map, and the page write. */
  wikiDir: string;
  /** How long to wait for the write lock before returning `busy`. */
  lockWaitMs?: number;
  /** Injectable git + clock (tests). */
  git?: GitPort;
  now?: () => Date;
};

/** A derived Reference's citation-unit key, for dedup within one body. */
function unitKey(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path}#${ref.symbol}`;
  if (ref.kind === "lines") return `${ref.path}#L${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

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

    const key = unitKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(ref);
  }

  return { references, errors };
}

/**
 * Strict resolution (ADR-0027): every derived Reference must resolve against
 * the current source, or the save is rejected. This is what makes a
 * direct-authored page born Fresh — the author is right there and can fix a
 * typo'd symbol instantly, where a page born Broken would banner on first
 * render.
 */
export async function resolveReferencesStrictly(
  references: Reference[],
  cwd: string,
): Promise<string[]> {
  const errors: string[] = [];
  for (const ref of references) {
    const file = await readProjectFile(cwd, ref.path);
    if (file.kind === "unsafe-path") {
      errors.push(`"${ref.path}": path escapes the project root.`);
      continue;
    }
    if (file.kind === "missing") {
      errors.push(`"${ref.path}": cited file does not exist.`);
      continue;
    }

    if (ref.kind === "symbol") {
      const lang = langForPath(ref.path);
      if (!lang) {
        errors.push(
          `"${ref.path}#${ref.symbol}": symbol citations are not supported for this file type — cite lines={[start, end]} or the whole file instead.`,
        );
        continue;
      }
      const resolved = await defaultSymbolResolver(file.text, lang, ref.symbol);
      if (!resolved) {
        errors.push(
          `"${ref.path}#${ref.symbol}": symbol does not resolve in the current source.`,
        );
      }
    } else if (ref.kind === "lines") {
      if (sliceLines(file.text, ref.lines) === null) {
        errors.push(
          `"${ref.path}" lines ${ref.lines[0]}-${ref.lines[1]}: range is out of bounds (must be 1-based, ascending, within the file).`,
        );
      }
    }
  }
  return errors;
}

/** Reference → the raw frontmatter object it serializes as. */
function referenceData(ref: Reference): Record<string, unknown> {
  if (ref.kind === "symbol") return { kind: "symbol", path: ref.path, symbol: ref.symbol };
  if (ref.kind === "lines") return { kind: "lines", path: ref.path, lines: ref.lines };
  return { kind: "file", path: ref.path };
}

/**
 * Create a page from directly-authored content. See the module doc for the
 * contract; dedup-at-source and the update path arrive with COD-61/COD-62.
 */
export async function savePage(
  input: SavePageInput,
  opts: SavePageOptions,
): Promise<SavePageOutcome> {
  const { cwd, wikiDir } = opts;
  const errors: string[] = [];

  // -- Input-shape validation (cheap, before any IO) ---------------------
  if (!PAGE_TYPES.includes(input.type)) {
    errors.push(
      `Unknown page type "${input.type}". Allowed: ${PAGE_TYPES.join(", ")}.`,
    );
  }
  const titleCheck = validateTitle(input.title);
  if (!titleCheck.ok) errors.push(...titleCheck.errors);

  const body = input.body.replace(/^﻿/, "");
  if (/^\s*---\r?\n/.test(body)) {
    errors.push(
      "body must not include frontmatter — submit title/type/parentId as fields; CodeWiki assembles and stamps the frontmatter itself.",
    );
  }
  if (!body.trim()) {
    errors.push("body is empty.");
  }

  const comp = validateComponents(body);
  if (!comp.ok) errors.push(...comp.errors);

  // -- Derive references from the body's citations (ADR-0027) ------------
  const derived = deriveReferences(body);
  errors.push(...derived.errors);

  if (errors.length === 0) {
    errors.push(...(await resolveReferencesStrictly(derived.references, cwd)));
  }

  // -- Forest parent must exist (create-only; moves are Consolidation's) --
  const map: RoutingMap = await loadOrBuildRoutingMap(wikiDir);
  const parent = input.parentId ?? null;
  if (parent && !map.pages.some((p) => p.id === parent)) {
    errors.push(
      `parentId "${parent}" does not name an existing page — check the routing map.`,
    );
  }

  if (errors.length > 0) return { status: "invalid", errors };

  // -- Stamp what CodeWiki alone may assert (ADR-0027) -------------------
  // The sha anchors drift for the page's whole life; a missing HEAD is a
  // hard environment error, mirroring generate-page.
  const sha = await (opts.git ?? systemGit).headSha(cwd);
  if (!sha) {
    throw new SavePageError(
      `Cannot save: ${cwd} is not a git repository (or git is unavailable). ` +
        `CodeWiki anchors every page to a commit for drift detection.`,
    );
  }
  const now = opts.now?.() ?? new Date();

  const pageId = newPageId();
  const data: Record<string, unknown> = {
    id: pageId,
    title: input.title,
    type: input.type,
    ...(parent ? { parent } : {}),
    provenance: "direct",
    generated_at_sha: sha,
    generated_at: now.toISOString(),
    generated_by: { agent_id: "direct", version: null },
    references: derived.references.map(referenceData),
  };

  let source = joinPage(data, body.trim() + "\n");

  // The ADR-0007 compile gate: anything accepted into the wiki must compile.
  // Loaded lazily so the live endpoint's static module graph stays Next-free
  // (same discipline as expand-service's generate import, ADR-0020).
  try {
    const { compilePage } = await import("./render");
    await compilePage(source);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { status: "invalid", errors: [`Page does not compile: ${message}`] };
  }

  // -- Integrate under the global write lock -----------------------------
  const result = await withExpandLock<SavePageOutcome>(
    wikiDir,
    async () => {
      // Bind cross-links to target ids (ADR-0013) and capture drift hashes
      // (ADR-0002). Strict validation above guarantees every reference
      // resolves, so capture stamps them all — born Fresh by construction.
      source = bindCrossLinkIds(source, map);
      source = await captureReferenceHashes(source, cwd);

      const written = await (async () => {
        for (let i = 0; ; i++) {
          const slug = await resolveSlug(input.title, wikiDir);
          try {
            return await writePage(slug, source, { wikiDir, overwrite: false });
          } catch (err) {
            if (!(err instanceof PageExistsError) || i >= 4) throw err;
          }
        }
      })();

      // Best-effort, as everywhere: the page is on disk; a failed rebuild
      // self-heals on the next structural change.
      await writeRoutingMap(wikiDir).catch(() => {});

      return {
        status: "created",
        page: {
          id: pageId,
          slug: written.slug,
          title: input.title,
          url: `/wiki/${written.slug}`,
        },
      };
    },
    { waitMs: opts.lockWaitMs },
  );

  if (!result.ok) return { status: "busy" };
  return result.value;
}
