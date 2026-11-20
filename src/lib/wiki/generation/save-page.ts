/**
 * Direct authoring: the Live endpoint's write operation.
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
 * errors as a branchable `status: "invalid"` (the caller fixes and resubmits,
 * per the Live endpoint's result convention).
 *
 * The write runs under the wiki write lock (one writer per `.codewiki/`),
 * but the generation *budget* does not apply — nothing is spawned here, and a
 * page-spamming agent is caught by the Review queue, not a rate limiter.
 */

import type { GitPort } from "@/lib/git";
import { systemGit } from "@/lib/git";
import { langForPath } from "@/lib/code/treesitter";
import { defaultSymbolResolver } from "@/lib/code/symbol-index";
import { symbolAmbiguityGuidance } from "@/lib/code/symbol";
import { readProjectFile, sliceLines } from "@/lib/code/read-source";
import { findDuplicate } from "@/lib/wiki/search/expand";
import { joinPage, splitPage } from "@/lib/wiki/page/frontmatter";
import { withWikiWriteOrBusy } from "@/lib/wiki/store/write-lock";
import { newPageId } from "@/lib/wiki/page/id";
import {
  checkDraftAcceptance,
  prepare,
  publish,
  type PreparedPage,
  type PrepareResult,
} from "@/lib/wiki/publication/publication";
import { readPage } from "@/lib/wiki/store/read";
import {
  loadOrBuildRoutingMap,
  routingMapPageById,
  routingMapPagePositions,
  type RoutingMap,
  type RoutingMapEntry,
} from "@/lib/wiki/store/routing-map";
import {
  CAPABILITY_STATUS,
  PAGE_TYPES,
  linesUnit,
  referenceAnchor,
  symbolUnit,
  type CapabilityStatus,
  type PageType,
  type Reference,
} from "@/lib/wiki/page/schema";
import { mayFoldUpdateExisting, type CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import { OperationError } from "@/lib/outcome";
import { canonicalizeCitationBody, deriveReferences } from "@/lib/wiki/page/citation-references";
import { canonicalPageUrl, pageIdKey } from "@/lib/wiki/page/page-url";
import {
  createRepositoryPathResolver,
  type RepositoryPathResolver,
} from "@/lib/repository-path";

/**
 * What keeps a save from being judged at all (no HEAD to stamp, no Page with
 * the id, unparseable frontmatter): a `conflict` refusal the caller reads,
 * never a branchable outcome.
 */
export class SavePageError extends OperationError {
  constructor(message: string) {
    super("conflict", message);
    this.name = "SavePageError";
  }
}

export type SavePageInput = {
  /**
   * Present ⇒ update that page in place (full replacement of the content
   * fields); absent ⇒ create. id and slug are immutable, provenance is origin
   * and never restamped, and `parentId` may not differ from the existing
   * parent — moves belong to Consolidation.
   */
  id?: string;
  title: string;
  type: PageType;
  /** Forest parent's page id. Omit for a root. Create-only. */
  parentId?: string | null;
  /** The MDX body, WITHOUT frontmatter — CodeWiki assembles the file. */
  body: string;
  /**
   * The page's reuse surface: intent-prose descriptions of
   * reusable functions the page documents. Explicit input — purpose and reuse
   * status can't be derived from the body, unlike references. A content
   * field: on update the submitted list fully replaces the existing one
   * (absent ⇒ empty). Hashes are captured at write time, never accepted.
   */
  capabilities?: SaveCapabilityInput[];
  /**
   * Chart ids of State charts an update removes from the Page on purpose. An
   * update keeps every chart the Page holds unless it is named here: a body
   * that merely leaves one out is `invalid`. Ignored on a create.
   */
  removedStateCharts?: string[];
  /**
   * The bytes of the Page this update was built from. An update that names
   * them is refused, as `invalid`, when the Page on disk reads otherwise: a
   * body built from an older Page must not replace what was written since.
   * For a caller that held the update for a review. Ignored on a create.
   */
  expectedSource?: string;
};

type SaveCapabilityInput = {
  path: string;
  symbol: string;
  /** Intent-prose: what this does, in the words a searcher would type. */
  purpose: string;
  status: CapabilityStatus;
};

type SavedPageRef = { id: string; slug: string; title: string; url: string };

export type SavePageOutcome =
  | { status: "created"; page: SavedPageRef; warnings?: string[] }
  | { status: "updated"; page: SavedPageRef }
  | { status: "duplicate"; page: SavedPageRef; score: number }
  | { status: "invalid"; errors: string[] }
  | { status: "busy" }
  /** The caller's authority may not take this write. Nothing was written. */
  | { status: "forbidden"; message: string }
  /**
   * Monotone capture (I6) would not let this update's stamp move the
   * Page's evidence behind what it already holds: the code repository's
   * checkout has to move first. No content edit clears it, so it is not
   * `invalid`. Nothing was written.
   */
  | ({ status: "needs-checkout-remedy" } & CheckoutRemedyRefusal);

type SavePageOptions = {
  /** Source root: where references are resolved and hashed. */
  cwd: string;
  /** Wiki output dir: lock, routing map, and the page write. */
  wikiDir: string;
  /**
   * Who the write acts for. Required, so no entry point can forget it: an
   * update under `unattended` authority is forbidden.
   */
  authority: CallerAuthority;
  /** How long to wait for the write lock before returning `busy`. */
  lockWaitMs?: number;
  /** Injectable git + clock (tests). */
  git?: GitPort;
  now?: () => Date;
};

/**
 * Capability anchors are validated exactly as strictly as symbol References: a
 * Capability is symbol-anchored by construction, so a non-resolving anchor
 * rejects the save through the same channel.
 */
async function resolveCapabilityAnchors(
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
 * Strict resolution: every derived Reference must resolve against
 * the current source, or the save is rejected. This is what makes a
 * direct-authored page born Fresh — the author is right there and can fix a
 * typo'd symbol instantly, where a page born Broken would banner on first
 * render.
 */
async function resolveReferencesStrictly(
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

/** An existing page's view of one of the new page's citation units. */
function entryCitesUnit(entry: RoutingMapEntry, ref: Reference): boolean {
  if (ref.kind === "symbol") {
    // Hierarchical matching: a whole-file citation subsumes every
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

/**
 * Source-overlap *warning*: overlap is never grounds for rejection
 * — a Flow and a Module legitimately cite the same code — but an agent about
 * to duplicate a page's whole citation footprint should hear about it.
 * Heuristic: warn when an existing page already cites at least half of the
 * new page's units, with a minimum of two shared units so a single shared
 * hub symbol doesn't cry wolf.
 *
 * The advice follows `authority`: only a caller that may update an existing
 * Page is told to, so an Unattended create is steered at a
 * cross-link, never at the update its endpoint would refuse.
 */
function overlapWarnings(
  references: Reference[],
  map: RoutingMap,
  authority: CallerAuthority,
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
    const shared = references.filter((r) => entryCitesUnit(entry, r)).length;
    if (shared > (best?.shared ?? 0)) best = { entry, shared };
  }
  if (!best || best.shared < 2 || best.shared / references.length < 0.5) {
    return [];
  }
  return [
    `High source overlap with "${best.entry.title}" (${best.entry.slug}): ` +
      `${best.shared} of ${references.length} cited units are already cited there — ` +
      (mayFoldUpdateExisting(authority)
        ? `consider cross-linking, or updating that page via save_page with its id instead.`
        : `consider cross-linking to it instead (an Unattended run cannot update that page).`),
  ];
}

/** Create or update a page from directly-authored content; the module doc states the contract. */
export async function savePage(
  input: SavePageInput,
  opts: SavePageOptions,
): Promise<SavePageOutcome> {
  const { cwd, wikiDir } = opts;

  // -- Authority, before anything is read or written ----------------------
  // An Unattended run may create Pages but never update one. The
  // refusal comes first, ahead of validation, the write lock and the routing
  // map load (which can itself rebuild index.json), so a refused update
  // persists nothing and no resubmission can be mistaken for a fix.
  if (input.id !== undefined && !mayFoldUpdateExisting(opts.authority)) {
    return {
      status: "forbidden",
      message:
        "An Unattended run may create Pages but never update one; " +
        `Page "${input.id}" was not changed.`,
    };
  }

  const errors: string[] = [];
  const isUpdate = input.id !== undefined;

  // -- Input-shape validation (cheap, before any IO) ---------------------
  if (!PAGE_TYPES.includes(input.type)) {
    errors.push(
      `Unknown page type "${input.type}". Allowed: ${PAGE_TYPES.join(", ")}.`,
    );
  }

  let body = input.body.replace(/^\uFEFF/, "");
  if (/^\s*---\r?\n/.test(body)) {
    errors.push(
      "body must not include frontmatter — submit title/type/parentId as fields; CodeWiki assembles and stamps the frontmatter itself.",
    );
  }
  if (!body.trim()) {
    errors.push("body is empty.");
  }

  // An update must not inspect its target or routing map until it owns the
  // write lock: either snapshot can otherwise be stale by the time the page is
  // rewritten. Creates retain the cheap pre-lock validation, then re-load the
  // map under the lock before deduplication and cross-link binding.
  const initialMap: RoutingMap | null = isUpdate ? null : await loadOrBuildRoutingMap(wikiDir);

  // -- The Direct-authoring rows' acceptance -------------------
  // Direct authors are held to the rules spawned Agents are — the shared
  // authoring contract promises one standard, so a wall of text must not be
  // able to enter through the Live endpoint instead — with every failure
  // named at once. An update's CrossLinks are judged by Publication, against
  // the map read under the lock.
  errors.push(
    ...(await checkDraftAcceptance(isUpdate ? "direct-update" : "direct-create", body, {
      cwd,
      git: opts.git,
      title: input.title,
      ...(initialMap ? { map: initialMap } : {}),
    })),
  );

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

  // -- Derive references from the body's citations ------------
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

  let pageId = input.id ?? newPageId();
  const canonicalParent = parentEntry?.id ?? null;

  /**
   * Publication owns identity, Provenance, the Freshness anchor, drift
   * evidence, Monotone capture and the acceptance gate.
   * Its refusals become outcomes the caller branches on: the checkout has to
   * move (`needs-checkout-remedy`), the authority may not write (`forbidden`),
   * or the content or its cited paths must change (`invalid`, naming the
   * unclean paths). The rest — no git, a HEAD off the Trunk, a misconfigured
   * trunk, a git that could not answer — are environment errors on this
   * surface, so they reach the Live endpoint's caller through the same channel
   * a missing repository always did.
   */
  const accept = (
    result: PrepareResult,
  ): { ok: true; page: PreparedPage } | { ok: false; outcome: SavePageOutcome } => {
    if (result.ok) return { ok: true, page: result.page };
    if (result.refusal) {
      return { ok: false, outcome: { status: "needs-checkout-remedy", ...result.refusal } };
    }
    switch (result.code) {
      case "forbidden":
        return { ok: false, outcome: { status: "forbidden", message: result.errors.join(" ") } };
      case "invalid":
      case "unclean-source":
        return { ok: false, outcome: { status: "invalid", errors: result.errors } };
      default:
        throw new SavePageError(result.errors.join(" "));
    }
  };

  // -- Integrate under the global write lock -----------------------------
  const result = await withWikiWriteOrBusy<SavePageOutcome>(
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
        if (input.expectedSource !== undefined && raw.source !== input.expectedSource) {
          return {
            status: "invalid",
            errors: [
              `The Page "${entry.slug}" changed since this update was built. Nothing was written: build the update again from the Page as it is now.`,
            ],
          };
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
        data.references = derived.references.map(referenceAnchor);
        // Capabilities are a content field: the submitted list fully replaces
        // the existing one, absent ⇒ none (no partial patch, same as body and
        // references).
        if (capabilities.length) data.capabilities = capabilities.map(capabilityData);
        else delete data.capabilities;

        // The prior is the Page read above under this lock, never the
        // candidate: its References were just rebuilt from the body, so any
        // `located_at` the Page held is gone from it (Monotone capture).
        const accepted = accept(
          await prepare({
            intent: { kind: "direct-update", id: pageId },
            source: joinPage(data, body.trim() + "\n"),
            prior: raw.source,
            removedStateCharts: input.removedStateCharts,
            cwd,
            wikiDir,
            slug: entry.slug,
            map: lockedMap,
            authority: opts.authority,
            git: opts.git,
            now: opts.now,
          }),
        );
        if (!accepted.ok) return accepted.outcome;

        const written = await publish(accepted.page, {
          wikiDir,
          context: "save_page update",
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

      // Dedup-at-source, authoritative: re-load the map *under*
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
      const warnings = overlapWarnings(derived.references, lockedMap, opts.authority);

      // Strict resolution above guarantees every derived Reference resolves, so
      // capture stamps them all and the Page is born Fresh by construction.
      const accepted = accept(
        await prepare({
          intent: {
            kind: "direct-create",
            id: pageId,
            parent: canonicalParent,
          },
          source: joinPage(
            {
              title: input.title,
              type: input.type,
              references: derived.references.map(referenceAnchor),
              ...(capabilities.length
                ? { capabilities: capabilities.map(capabilityData) }
                : {}),
            },
            body.trim() + "\n",
          ),
          prior: null,
          cwd,
          wikiDir,
          map: lockedMap,
          authority: opts.authority,
          git: opts.git,
          now: opts.now,
        }),
      );
      if (!accepted.ok) return accepted.outcome;

      const written = await publish(accepted.page, {
        wikiDir,
        context: "save_page create",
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
