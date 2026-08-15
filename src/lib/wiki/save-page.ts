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
import {
  langForPath,
  defaultSymbolResolver,
  symbolAmbiguityGuidance,
} from "@/lib/drift/treesitter";
import { readProjectFile, sliceLines } from "@/lib/drift/read-source";
import { bindCrossLinkIds, validateCrossLinkTargets } from "./crosslinks";
import { findDuplicate } from "./expand";
import { joinPage, splitPage } from "@/lib/drift/frontmatter";
import { withExpandLock } from "./expand-lock";
import { newPageId } from "./id";
import { readPage } from "./read";
import {
  loadOrBuildRoutingMap,
  routingMapPageById,
  routingMapPagePositions,
  symbolUnit,
  linesUnit,
  reportRoutingMapRebuildFailure,
  writeRoutingMap,
  type RoutingMap,
  type RoutingMapEntry,
} from "./routing-map";
import {
  CAPABILITY_STATUS,
  PAGE_TYPES,
  type CapabilityStatus,
  type PageType,
  type Reference,
} from "./schema";
import { validateTitle } from "./title-rule";
import { scannableBody, validateComponents } from "./validate";
import { validatePageCompleteness } from "./page-completeness";
import { validatePageStructure } from "./page-structure";
import { PageExistsError, resolveSlug, writePage } from "./write";
import { canonicalPageUrl, pageIdKey } from "./page-url";
import {
  canonicalizeCitationBody,
  createRepositoryPathResolver,
  type RepositoryPathResolver,
} from "@/lib/repository-path";

/** Environment failures the MCP layer surfaces as caller-facing errors. */
export class SavePageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SavePageError";
  }
}

export type SavePageInput = {
  /**
   * Present ⇒ update that page in place (full replacement of the content
   * fields); absent ⇒ create. id and slug are immutable, provenance is origin
   * and never restamped, and `parentId` may not differ from the existing
   * parent — moves belong to Consolidation (ADR-0015/0027).
   */
  id?: string;
  title: string;
  type: PageType;
  /** Forest parent's page id. Omit for a root. Create-only (ADR-0027). */
  parentId?: string | null;
  /** The MDX body, WITHOUT frontmatter — CodeWiki assembles the file. */
  body: string;
  /**
   * The page's reuse surface (ADR-0025/0026): intent-prose descriptions of
   * reusable functions the page documents. Explicit input — purpose and reuse
   * status can't be derived from the body, unlike references. A content
   * field: on update the submitted list fully replaces the existing one
   * (absent ⇒ empty). Hashes are captured at write time, never accepted.
   */
  capabilities?: SaveCapabilityInput[];
};

export type SaveCapabilityInput = {
  path: string;
  symbol: string;
  /** Intent-prose: what this does, in the words a searcher would type. */
  purpose: string;
  status: CapabilityStatus;
};

export type SavedPageRef = { id: string; slug: string; title: string; url: string };

export type SavePageOutcome =
  | { status: "created"; page: SavedPageRef; warnings?: string[] }
  | { status: "updated"; page: SavedPageRef }
  | { status: "duplicate"; page: SavedPageRef; score: number }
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
 * Capability anchors are validated exactly as strictly as symbol References
 * (ADR-0027): a Capability is symbol-anchored by construction (ADR-0025), so
 * a non-resolving anchor rejects the save through the same channel.
 */
export async function resolveCapabilityAnchors(
  capabilities: SaveCapabilityInput[],
  cwd: string,
): Promise<string[]> {
  const results = await Promise.all(capabilities.map(async (cap) => {
    const errors: string[] = [];
    if (!CAPABILITY_STATUS.includes(cap.status)) {
      errors.push(
        `capability "${cap.path}#${cap.symbol}": unknown status "${cap.status}" — allowed: ${CAPABILITY_STATUS.join(", ")}.`,
      );
      return errors;
    }
    if (!cap.purpose.trim()) {
      errors.push(
        `capability "${cap.path}#${cap.symbol}": purpose is empty — describe what it does in the words a searcher would type.`,
      );
      return errors;
    }
    const file = await readProjectFile(cwd, cap.path);
    if (file.kind !== "ok") {
      errors.push(
        `capability "${cap.path}#${cap.symbol}": cited file ${
          file.kind === "missing"
            ? "does not exist"
            : file.kind === "oversized"
              ? `exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes)`
              : "escapes the project root"
        }.`,
      );
      return errors;
    }
    const lang = langForPath(cap.path);
    if (!lang) {
      errors.push(
        `capability "${cap.path}#${cap.symbol}": symbol anchors are not supported for this file type.`,
      );
      return errors;
    }
    const resolved = await defaultSymbolResolver(file.text, lang, cap.symbol);
    if (!resolved) {
      errors.push(
        `capability "${cap.path}#${cap.symbol}": anchor symbol does not resolve in the current source.`,
      );
    } else if (resolved.ambiguous) {
      errors.push(
        `capability "${cap.path}#${cap.symbol}": anchor symbol is ambiguous — ` +
          `${symbolAmbiguityGuidance(cap.symbol, resolved.ambiguousContainers)}`,
      );
    }
    return errors;
  }));
  return results.flat();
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
  const results = await Promise.all(references.map(async (ref) => {
    const errors: string[] = [];
    const file = await readProjectFile(cwd, ref.path);
    if (file.kind === "unsafe-path") {
      errors.push(`"${ref.path}": path escapes the project root.`);
      return errors;
    }
    if (file.kind === "missing") {
      errors.push(`"${ref.path}": cited file does not exist.`);
      return errors;
    }
    if (file.kind === "oversized") {
      errors.push(
        `"${ref.path}": cited file exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes).`,
      );
      return errors;
    }

    if (ref.kind === "symbol") {
      const lang = langForPath(ref.path);
      if (!lang) {
        errors.push(
          `"${ref.path}#${ref.symbol}": symbol citations are not supported for this file type — cite lines={[start, end]} or the whole file instead.`,
        );
        return errors;
      }
      const resolved = await defaultSymbolResolver(file.text, lang, ref.symbol);
      if (!resolved) {
        errors.push(
          `"${ref.path}#${ref.symbol}": symbol does not resolve in the current source.`,
        );
      } else if (resolved.ambiguous) {
        errors.push(
          `"${ref.path}#${ref.symbol}": symbol is ambiguous — ` +
            `${symbolAmbiguityGuidance(ref.symbol, resolved.ambiguousContainers)}`,
        );
      }
    } else if (ref.kind === "lines") {
      if (sliceLines(file.text, ref.lines) === null) {
        errors.push(
          `"${ref.path}" lines ${ref.lines[0]}-${ref.lines[1]}: range is out of bounds (must be 1-based, ascending, within the file).`,
        );
      }
    }
    return errors;
  }));
  return results.flat();
}

/** Capability input → the raw frontmatter object it serializes as. */
function capabilityData(cap: SaveCapabilityInput): Record<string, unknown> {
  return {
    path: cap.path,
    symbol: cap.symbol,
    purpose: cap.purpose,
    status: cap.status,
  };
}

/** Reference → the raw frontmatter object it serializes as. */
function referenceData(ref: Reference): Record<string, unknown> {
  if (ref.kind === "symbol") return { kind: "symbol", path: ref.path, symbol: ref.symbol };
  if (ref.kind === "lines") return { kind: "lines", path: ref.path, lines: ref.lines };
  return { kind: "file", path: ref.path };
}

/** An existing page's view of one of the new page's citation units. */
function entryCitesUnit(entry: RoutingMapEntry, ref: Reference): boolean {
  if (ref.kind === "symbol") {
    // Hierarchical matching (ADR-0019): a whole-file citation subsumes every
    // symbol unit of that file.
    return (
      entry.symbols.includes(symbolUnit(ref.path, ref.symbol)) ||
      entry.files.includes(ref.path)
    );
  }
  if (ref.kind === "lines") return entry.lines.includes(linesUnit(ref.path, ref.lines));
  return (
    entry.files.includes(ref.path) ||
    entry.symbols.some((s) => s.startsWith(`${ref.path}#`))
  );
}

let overlapWarningCandidateChecks = 0;

/** Test-only operation counter for overlap candidate narrowing. */
export function _clearOverlapWarningStatsForTests(): void {
  overlapWarningCandidateChecks = 0;
}

export function _overlapWarningStatsForTests(): {
  candidateChecks: number;
} {
  return { candidateChecks: overlapWarningCandidateChecks };
}

/**
 * Source-overlap *warning* (ADR-0027): overlap is never grounds for rejection
 * — a Flow and a Module legitimately cite the same code — but an agent about
 * to duplicate a page's whole citation footprint should hear about it.
 * Heuristic: warn when an existing page already cites at least half of the
 * new page's units, with a minimum of two shared units so a single shared
 * hub symbol doesn't cry wolf.
 */
export function overlapWarnings(
  references: Reference[],
  map: RoutingMap,
): string[] {
  if (references.length < 2) return [];
  // Reverse indexes narrow the candidate pages to those that cite one of the
  // referenced paths/units. Keep the exact per-entry predicate below: a
  // line-range citation does not overlap a whole-file or symbol citation under
  // the existing warning semantics, even though all share `byFile`.
  const candidateIds = new Set<string>();
  for (const ref of references) {
    for (const id of map.byFile[ref.path] ?? []) candidateIds.add(id);
    if (ref.kind === "symbol") {
      for (const id of map.bySymbol[symbolUnit(ref.path, ref.symbol)] ?? []) {
        candidateIds.add(id);
      }
    }
  }
  const candidatePositions = new Set<number>();
  for (const id of candidateIds) {
    for (const position of routingMapPagePositions(map, id)) {
      candidatePositions.add(position);
    }
  }
  const orderedPositions = [...candidatePositions].sort((a, b) => a - b);
  let best: { entry: RoutingMapEntry; shared: number } | null = null;
  for (const position of orderedPositions) {
    const entry = map.pages[position];
    if (!entry) continue;
    overlapWarningCandidateChecks++;
    const shared = references.filter((r) => entryCitesUnit(entry, r)).length;
    if (shared > (best?.shared ?? 0)) best = { entry, shared };
  }
  if (!best || best.shared < 2 || best.shared / references.length < 0.5) {
    return [];
  }
  return [
    `High source overlap with "${best.entry.title}" (${best.entry.slug}): ` +
      `${best.shared} of ${references.length} cited units are already cited there — ` +
      `consider cross-linking, or updating that page via save_page with its id instead.`,
  ];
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

  let body = input.body.replace(/^﻿/, "");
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
  const completeness = validatePageCompleteness(body);
  if (!completeness.ok) errors.push(...completeness.errors);
  // Direct authors get the same structural gate as spawned Agents — the
  // shared authoring contract promises one standard, so a wall of text must
  // not be able to enter through the Live endpoint instead.
  const structure = validatePageStructure(body);
  if (!structure.ok) errors.push(...structure.errors);

  // -- Canonicalize citation paths before deriving References -------------
  // The body and the stamped frontmatter must share one spelling so the
  // routing reverse index and drift changed-set can agree across platforms.
  let resolveRepositoryPath: RepositoryPathResolver | null = null;
  const getRepositoryPathResolver = async (): Promise<RepositoryPathResolver> => {
    resolveRepositoryPath ??= await createRepositoryPathResolver(cwd, opts.git ?? systemGit);
    return resolveRepositoryPath;
  };
  if (errors.length === 0 && /<Citation\b/.test(body)) {
    const canonicalBody = await canonicalizeCitationBody(
      body,
      await getRepositoryPathResolver(),
    );
    if (!canonicalBody.ok) errors.push(...canonicalBody.errors);
    else body = canonicalBody.body;
  }

  // -- Derive references from the body's citations (ADR-0027) ------------
  const derived = deriveReferences(body);
  errors.push(...derived.errors);

  const capabilities = (input.capabilities ?? []).map((capability) => ({ ...capability }));
  if (errors.length === 0) {
    for (const capability of capabilities) {
      const resolved = await (await getRepositoryPathResolver())(capability.path);
      if (!resolved.ok) errors.push(resolved.error);
      else capability.path = resolved.path;
    }
  }
  if (errors.length === 0) {
    const [referenceErrors, capabilityErrors] = await Promise.all([
      resolveReferencesStrictly(derived.references, cwd),
      resolveCapabilityAnchors(capabilities, cwd),
    ]);
    errors.push(...referenceErrors, ...capabilityErrors);
  }

  // An update must not inspect its target or routing map until it owns the
  // write lock: either snapshot can otherwise be stale by the time the page is
  // rewritten. Creates retain the cheap pre-lock validation, then re-load the
  // map under the lock before deduplication and cross-link binding.
  const initialMap: RoutingMap | null =
    input.id === undefined ? await loadOrBuildRoutingMap(wikiDir) : null;
  if (initialMap) {
    errors.push(...validateCrossLinkTargets(body, initialMap, [input.title]));
  }

  // -- Forest parent rules ------------------------------------------------
  // Create: the parent must exist (a Sub-page is additive growth). Update
  // validation is deferred until the locked target snapshot is available.
  const parent = input.parentId ?? null;
  const parentEntry =
    input.id === undefined && parent && initialMap
      ? routingMapPageById(initialMap, parent)
      : null;
  if (
    input.id === undefined &&
    parent &&
    !parentEntry
  ) {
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

  // The ADR-0007 renderability gate: anything accepted into the wiki must
  // compile and every Mermaid chart must parse under the reader's grammar.
  // Loaded lazily so the live endpoint's static module graph stays Next-free
  // (same discipline as expand-service's generate import, ADR-0020).
  const validateRenderable = async (candidate: string) => {
    const { checkPageRenderability } = await import("./renderability");
    return checkPageRenderability(candidate);
  };

  const isUpdate = input.id !== undefined;
  let pageId = input.id ?? newPageId();
  const canonicalParent = parentEntry?.id ?? null;
  let source = "";

  // Creates can assemble their complete source before taking the lock because
  // no existing corpus data is being preserved or overwritten. Update source
  // assembly is intentionally deferred into the locked callback below.
  if (!isUpdate) {
    const data: Record<string, unknown> = {
      id: pageId,
      title: input.title,
      type: input.type,
      // Direct-authored pages are always content. Structural Area/Category
      // roles belong to CodeWiki-owned flows; an explicit stamp is required
      // only for an `overview` lens because legacy role inference treats an
      // unstamped overview as an Area. Other lenses use the absent-role
      // content default.
      ...(input.type === "overview" ? { role: "content" } : {}),
      ...(canonicalParent ? { parent: canonicalParent } : {}),
      provenance: "direct",
      generated_at_sha: sha,
      generated_at: now.toISOString(),
      generated_by: { agent_id: "direct", version: null },
      references: derived.references.map(referenceData),
      ...(capabilities.length
        ? { capabilities: capabilities.map(capabilityData) }
        : {}),
    };
    source = joinPage(data, body.trim() + "\n");
    const initialRenderability = await validateRenderable(source);
    if (!initialRenderability.ok) {
      return { status: "invalid", errors: initialRenderability.errors };
    }
  }

  // -- Integrate under the global write lock -----------------------------
  const result = await withExpandLock<SavePageOutcome>(
    wikiDir,
    async () => {
      const lockedMap = await loadOrBuildRoutingMap(wikiDir);

      // Update: resolve the immutable target and assemble its replacement only
      // after the lock is held. The raw frontmatter object is the preservation
      // boundary (identity, provenance, parent, structural role, and unknown
      // keys all survive), so reading it before this lock would reintroduce a
      // stale-snapshot write race.
      if (isUpdate) {
        const entry = routingMapPageById(lockedMap, input.id!);
        const raw = entry ? await readPage(entry.slug, wikiDir) : null;
        if (!entry || !raw) {
          throw new SavePageError(
            `No page with id "${input.id}" — cannot update. Check the routing map for the page's id.`,
          );
        }
        // Preserve the stored canonical spelling in the update outcome and
        // generated URL even when the caller addressed the id case-insensitively.
        pageId = entry.id;
        const split = splitPage(raw.source);
        if (!split) {
          throw new SavePageError(
            `Page "${entry.slug}" (id ${input.id}) has unparseable frontmatter — repair its format before updating it.`,
          );
        }

        const updateErrors: string[] = [];
        if (input.parentId !== undefined) {
          const requested = input.parentId ?? null;
          const existingParent = split.frontmatter.parent ?? null;
          const sameParent =
            requested === null || existingParent === null
              ? requested === existingParent
              : pageIdKey(requested) === pageIdKey(existingParent);
          if (!sameParent) {
            updateErrors.push(
              `parentId may not change on update — re-parenting is a structural move, which belongs to Consolidation. ` +
                `The page's parent stays ${existingParent ? `"${existingParent}"` : "unset (root)"}.`,
            );
          }
        }
        updateErrors.push(...validateCrossLinkTargets(body, lockedMap, [input.title]));
        if (updateErrors.length > 0) {
          return { status: "invalid", errors: updateErrors };
        }

        // Full replacement of the content fields, on the fresh raw YAML
        // object, so identity (id), origin (provenance), forest position
        // (parent), structural role, and any keys outside our schema survive
        // the rewrite untouched.
        const data = split.data;
        data.title = input.title;
        data.type = input.type;
        data.generated_at_sha = sha;
        data.generated_at = now.toISOString();
        data.generated_by = { agent_id: "direct", version: null };
        // A complete Direct-authoring replacement changes the Page's prose and
        // evidence, so any prior explicit Revalidation is no longer an
        // attestation of this content.
        delete data.verified_at_sha;
        delete data.verified_at;
        delete data.verified_by;
        delete data.verified_source_clean;
        data.references = derived.references.map(referenceData);
        // Capabilities are a content field: the submitted list fully replaces
        // the existing one, absent ⇒ none (no partial patch, same as body and
        // references).
        if (capabilities.length) data.capabilities = capabilities.map(capabilityData);
        else delete data.capabilities;

        source = joinPage(data, body.trim() + "\n");
        const initialRenderability = await validateRenderable(source);
        if (!initialRenderability.ok) {
          return { status: "invalid", errors: initialRenderability.errors };
        }
        source = bindCrossLinkIds(source, lockedMap);
        source = await captureReferenceHashes(source, cwd);
        const finalRenderability = await validateRenderable(source);
        if (!finalRenderability.ok) {
          return { status: "invalid", errors: finalRenderability.errors };
        }
        const written = await writePage(entry.slug, source, {
          wikiDir,
          overwrite: true,
        });
        await writeRoutingMap(wikiDir).catch((error) => {
          reportRoutingMapRebuildFailure("save_page update", error);
        });
        return {
          status: "updated",
          page: {
            id: pageId,
            slug: written.slug,
            title: input.title,
            url: canonicalPageUrl({ id: pageId, title: input.title }),
          },
        };
      }

      // Dedup-at-source, authoritative (ADR-0027): re-load the map *under*
      // the lock — a racing create may have just landed the same concept —
      // and match on the title, exactly the coverage rule expand used.
      // Source overlap is deliberately not grounds for rejection.
      const hit = findDuplicate(lockedMap, input.title);
      if (hit) {
        return {
          status: "duplicate",
          score: hit.score,
          page: {
            id: hit.entry.id,
            slug: hit.entry.slug,
            title: hit.entry.title,
            url: canonicalPageUrl(hit.entry),
          },
        };
      }
      const warnings = overlapWarnings(derived.references, lockedMap);

      // Bind cross-links to target ids (ADR-0013) and capture drift hashes
      // (ADR-0002). Strict validation above guarantees every reference
      // resolves, so capture stamps them all — born Fresh by construction.
      source = bindCrossLinkIds(source, lockedMap);
      source = await captureReferenceHashes(source, cwd);
      const finalRenderability = await validateRenderable(source);
      if (!finalRenderability.ok) {
        return { status: "invalid", errors: finalRenderability.errors };
      }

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
      await writeRoutingMap(wikiDir).catch((error) => {
        reportRoutingMapRebuildFailure("save_page create", error);
      });

      return {
        status: "created",
        page: {
          id: pageId,
          slug: written.slug,
          title: input.title,
          url: canonicalPageUrl({ id: pageId, title: input.title }),
        },
        ...(warnings.length ? { warnings } : {}),
      };
    },
    { waitMs: opts.lockWaitMs },
  );

  if (!result.ok) return { status: "busy" };
  return result.value;
}
