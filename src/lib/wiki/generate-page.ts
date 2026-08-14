/**
 * Reusable per-page generation pipeline. Extracted from the original
 * `/api/generate/page` route so it can be driven from both:
 *
 *   - the HTTP route (one page from the New-page modal, or regen from the
 *     reader)
 *   - the outline-pass batch runner (many pages in parallel)
 *
 * The function does not know about SSE — it surfaces phase changes via a
 * caller-supplied `onEvent` callback. The HTTP route adapts those into
 * `data:` frames; the batch runner pipes them into per-page state updates.
 *
 * Validation discipline (one retry on validation failure) is preserved per
 * ADR-0007. Slug resolution + atomic write happens here; the route layer
 * stays thin.
 */

import type { Agent } from "@/lib/agents";
import {
  buildPagePrompt,
  buildPageRetryPrompt,
  buildReformatPrompt,
  type ExistingPage,
} from "@/lib/wiki/prompts";
import { checkPageFormat, salvageIdentity } from "@/lib/wiki/format-health";
import { extractMdx } from "@/lib/wiki/extract";
import {
  CODEWIKI_PAGE_COMPLETE,
  validatePageCompleteness,
} from "@/lib/wiki/page-completeness";
import { validatePageStructure } from "@/lib/wiki/page-structure";
import { validateTitle } from "@/lib/wiki/title-rule";
import { checkPageRenderability } from "@/lib/wiki/renderability";
import { PageExistsError, resolveSlug, writePage } from "@/lib/wiki/write";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import { captureReferenceHashes } from "@/lib/drift";
import { isValidSlug, readPage } from "@/lib/wiki/read";
import { joinPage, splitPage } from "@/lib/drift/frontmatter";
import { newPageId } from "@/lib/wiki/id";
import {
  stampIdentity,
  writeRoutingMap,
  reportRoutingMapRebuildFailure,
  loadRoutingMap,
  loadOrBuildRoutingMap,
  forestNodes,
  referencePaths,
  type RoutingMap,
} from "@/lib/wiki/routing-map";
import { validateForest } from "@/lib/wiki/categories";
import { pickParentByReferences } from "@/lib/wiki/consolidate";
import {
  bindCrossLinkIds,
  validateCrossLinkTargets,
} from "@/lib/wiki/crosslinks";
import type { PageType, Provenance, Role } from "@/lib/wiki/schema";
import type { GenEvent } from "@/lib/wiki/gen-events";
import { systemGit, type GitPort } from "@/lib/git";
import { canonicalPageUrl } from "@/lib/wiki/page-url";
import {
  canonicalizePageReferences,
  createRepositoryPathResolver,
  type RepositoryPathResolver,
} from "@/lib/repository-path";
import { mergeFileReferences } from "./file-references";

/**
 * Thrown when the agent child exits because we sent it SIGTERM in response
 * to an abort signal. Separate from a real failure so callers can map it
 * to a "Cancelled" UI state instead of an error.
 */
export class CancelledError extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

// The event contract lives in gen-events.ts with the stream consumers;
// re-exported so the server pipeline's importers are unaffected.
export type { GenEvent, GenPhase } from "@/lib/wiki/gen-events";

export type GenerateResult =
  | { ok: true; slug: string; path: string; url: string; attempts: number }
  | {
      ok: false;
      phase: string;
      errors: string[];
      attempts: number;
      message?: string;
      /** Best extracted MDX after terminal validation failure; never written. */
      preservedSource?: string | null;
    };

/** A validated Page whose disk publication is owned by an outer batch. */
export type DeferredGenerateResult = {
  ok: true;
  attempts: number;
  publish: () => Promise<Extract<GenerateResult, { ok: true }>>;
};

export type GenerateExecutionResult = GenerateResult | DeferredGenerateResult;

export type GenerateOptions = {
  agent: Agent;
  topic: string;
  type?: PageType | null;
  /** Source root: where the agent runs and references are resolved/hashed. */
  cwd: string;
  /** Wiki output dir (ADR-0023): where the page + routing map are written. */
  wikiDir: string;
  /** If set, regen-in-place: skip resolveSlug, overwrite the existing page. */
  overwriteSlug?: string;
  /**
   * Format repair for a malformed page (requires `overwriteSlug`). Instead of
   * researching the topic afresh, the prompt feeds the page's current broken
   * source back with its validation errors and asks for a format-only repair
   * that preserves the content. The title gate (ADR-0022) is skipped — a
   * repair must not force a retitle on a page that predates the rule.
   */
  reformat?: boolean;
  /** How this page was created (ADR-0014). Defaults to "outline". */
  provenance?: Provenance;
  /** Forest parent id (ADR-0013). Create target; regen may repeat, never move it. */
  parent?: string | null;
  /** Approved one-line Page purpose; stamped by CodeWiki after validation. */
  purpose?: string;
  /** Bounded hierarchy-aware context prepared by lifecycle-aware Planning. */
  planningBrief?: string;
  /**
   * Auto-file under a parent inferred from this page's citations (ADR-0015)
   * when no explicit `parent` is given and this isn't a regen. Set by the
   * ad-hoc New-page route so single pages join the forest instead of landing
   * flat; left off by the outline batch, whose forest is built by the first
   * consolidation.
   */
  autoFileParent?: boolean;
  /** Optional override for the SHA stamp (rare; defaults to git HEAD in cwd). */
  generatedAtSha?: string;
  /** Optional override for the ISO timestamp (rare; defaults to now). */
  generatedAt?: string;
  /** Abort signal to cancel mid-run. The agent's child is SIGTERMed. */
  abortSignal?: AbortSignal;
  /** Event callback for progress/log/done/error. Always called sequentially. */
  onEvent?: (event: GenEvent) => void;
  /** Git seam for the `generated_at_sha` stamp; tests inject a fake. */
  git?: GitPort;
  /** Pre-extracted first attempt from the opt-in grouped generation lane. */
  initialOutput?: { source: string | null; complete: boolean };
  /** Titles approved in the same batch, allowed before concurrent writes land. */
  knownPageTitles?: string[];
  /**
   * Full Louvain community for a bootstrap Area overview. This is a
   * code-owned jurisdiction ledger, not an Agent hint; ordinary overview and
   * content generation leaves it unset.
   */
  areaFiles?: readonly string[];
};

export type GenerateExecutionOptions = GenerateOptions & {
  /**
   * Prepare and validate the Page but leave its short write tail to the batch
   * publisher. Internal to outline batching; ordinary callers publish now.
   */
  deferPublish?: boolean;
};

/**
 * Validate a proposed forest parent against the map snapshot used by this
 * generation. The map is the structural contract (ADR-0013), so a caller may
 * only name an existing Page whose ancestor chain is itself intact. Simulate
 * the new content Page while checking invariants: a Category that is currently
 * empty becomes valid once this child lands, but existing cycles and all other
 * violations remain refusals.
 */
function validateParentTarget(parentId: string, map: RoutingMap): string[] {
  const parent = map.pages.find((page) => page.id === parentId);
  if (!parent) {
    return [`Parent "${parentId}" does not exist in the routing map.`];
  }

  const byId = new Map(map.pages.map((page) => [page.id, page]));
  const seen = new Set<string>();
  let current = parent;
  while (true) {
    if (seen.has(current.id)) {
      return [
        `Parent "${parentId}" is structurally invalid: its ancestor chain contains a cycle.`,
      ];
    }
    seen.add(current.id);
    if (current.parent === null) break;
    const ancestor = byId.get(current.parent);
    if (!ancestor) {
      return [
        `Parent "${parentId}" is structurally invalid: ancestor "${current.parent}" is missing from the routing map.`,
      ];
    }
    current = ancestor;
  }

  const proposedPageId = "__codewiki_parent_validation__";
  const violations = validateForest([
    ...forestNodes(map),
    {
      id: proposedPageId,
      label: proposedPageId,
      role: "content",
      parent: parentId,
      referenceCount: 0,
    },
  ]).filter(
    (violation) =>
      violation.id === parentId || violation.id === proposedPageId,
  );
  // The simulated child resolves the only expected pre-existing violation:
  // an otherwise valid Category with no children yet.
  const actionable = violations.filter(
    (violation) => violation.rule !== "category-empty",
  );
  if (actionable.length > 0) {
    return [
      `Parent "${parentId}" is structurally invalid: ${actionable[0].detail}`,
    ];
  }
  return [];
}

/** Validate the caller-owned parent field before an Agent run or publication. */
async function validateParentRequest(
  opts: GenerateExecutionOptions,
  existingMap: RoutingMap | null,
  wikiDir: string,
): Promise<string[]> {
  if (opts.parent === undefined) return [];
  if (opts.parent !== null && typeof opts.parent !== "string") {
    return ["Parent must be a Page id or null."];
  }

  const errors: string[] = [];
  if (opts.parent !== null) {
    // A fresh wiki has no committed map yet. Build the read-only fallback so
    // an explicit parent is still checked against pages already on disk, while
    // preserving the no-side-effect behavior of ordinary fresh generation.
    const parentMap =
      existingMap ?? (await loadOrBuildRoutingMap(wikiDir, { persist: false }));
    errors.push(...validateParentTarget(opts.parent, parentMap));
  }

  if (opts.overwriteSlug) {
    const existing = await readPage(opts.overwriteSlug, wikiDir);
    if (!existing) {
      errors.push(
        `Cannot validate parent for regeneration: page "${opts.overwriteSlug}" was not found.`,
      );
    } else {
      const parsed = splitPage(existing.source);
      const persistedParent = parsed?.frontmatter.parent ?? salvageIdentity(existing.source).parent;
      if (opts.parent !== persistedParent) {
        errors.push(
          `Cannot change parent during regeneration: requested ${opts.parent ?? "no parent"}, ` +
            `but page "${opts.overwriteSlug}" persists ${persistedParent ?? "no parent"}. ` +
            "Re-parenting belongs to Consolidation.",
        );
      }
    }
  }
  return errors;
}

export function generatePage(
  opts: GenerateOptions & { deferPublish: true },
): Promise<GenerateExecutionResult>;
export function generatePage(opts: GenerateOptions): Promise<GenerateResult>;
export async function generatePage(
  opts: GenerateExecutionOptions,
): Promise<GenerateExecutionResult> {
  const { agent, topic, cwd, wikiDir, abortSignal, onEvent } = opts;
  const emit = (e: GenEvent) => onEvent?.(e);

  if (opts.overwriteSlug && !isValidSlug(opts.overwriteSlug)) {
    return {
      ok: false,
      phase: "validation",
      errors: [`Invalid overwriteSlug "${opts.overwriteSlug}"`],
      attempts: 0,
    };
  }
  if (opts.reformat && !opts.overwriteSlug) {
    return {
      ok: false,
      phase: "validation",
      errors: ["reformat requires overwriteSlug — there is no page to repair"],
      attempts: 0,
    };
  }

  // The sha anchors drift detection for the page's whole life (ADR-0002); a
  // page stamped with a made-up value can never be drift-checked. Git is a v1
  // hard requirement, so a missing HEAD is a hard error, not an "unknown" stamp.
  const generatedAtSha =
    opts.generatedAtSha ?? (await (opts.git ?? systemGit).headSha(cwd));
  if (!generatedAtSha) {
    const message =
      `Cannot generate: ${cwd} is not a git repository (or git is unavailable). ` +
      `CodeWiki anchors every page to a commit for drift detection.`;
    emit({ kind: "error", phase: "git", message });
    return { ok: false, phase: "git", errors: [message], attempts: 0, message };
  }
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const type = opts.type ?? null;

  emit({
    kind: "start",
    agentId: agent.id,
    agentVersion: agent.version,
    agentModel: agent.model,
    agentEffort: agent.effort,
    topic,
    type,
    cwd,
    generatedAtSha,
    ...(opts.overwriteSlug ? { overwriteSlug: opts.overwriteSlug } : {}),
  });

  const runOnce = async (
    prompt: string,
  ): Promise<{
    source: string | null;
    complete: boolean;
    rawStdout: string;
    code: number | null;
  }> => {
    emit({ kind: "phase", phase: "spawning" });
    const { stdout, stderr, code } = await agent.invoke(prompt, {
      cwd,
      signal: abortSignal,
      onChunk: (chunk) => {
        emit({ kind: "agent-stdout", data: chunk });
      },
    });
    if (stderr) emit({ kind: "agent-stderr", data: stderr });
    emit({ kind: "phase", phase: "agent-exited", code });
    if (code !== 0) {
      // Exit 143 (= 128 + SIGTERM) is the signal we send when we cancel.
      // Map it to "Cancelled" rather than reporting it as an agent failure
      // — otherwise a clean cancel surfaces as a scary error to the user.
      if (abortSignal?.aborted || code === 143) {
        throw new CancelledError();
      }
      throw new Error(`Agent exited with non-zero code ${code}`);
    }
    emit({ kind: "phase", phase: "extracting" });
    const extracted = extractMdx(stdout);
    return { ...extracted, rawStdout: stdout, code };
  };

  // Load the wiki's current routing map once, up front. It feeds three things:
  // the existing-pages context in the prompt (so this page cross-links instead
  // of duplicating), the auto-file parent inference, and cross-link id binding
  // below. Null on a fresh wiki with no map yet — every consumer degrades to
  // "no other pages exist".
  const existingMap: RoutingMap | null = await loadRoutingMap(wikiDir);
  const existingPages: ExistingPage[] = existingMap
    ? existingMap.pages
        .filter((p) => p.slug !== opts.overwriteSlug)
        .map((p) => ({ title: p.title, type: p.type, purpose: p.purpose }))
    : [];

  const parentErrors = await validateParentRequest(opts, existingMap, wikiDir);
  if (parentErrors.length > 0) {
    emit({ kind: "error", phase: "validation", errors: parentErrors });
    return {
      ok: false,
      phase: "validation",
      errors: parentErrors,
      attempts: 0,
    };
  }

  let firstPrompt: string;
  if (opts.reformat) {
    // The subject of a reformat is the broken file itself, not the topic.
    // Re-run the format check here so the prompt names everything wrong at
    // once; a page that happens to pass gets the "normalize anyway" framing.
    const existing = await readPage(opts.overwriteSlug!, wikiDir);
    if (!existing) {
      const message = `Page "${opts.overwriteSlug}" not found — nothing to reformat.`;
      emit({ kind: "error", phase: "read", message });
      return { ok: false, phase: "read", errors: [message], attempts: 0, message };
    }
    // `checkPageFormat` answers "would this still render?"; structure answers
    // "is it still scannable?". A page can fail the second while passing the
    // first, so both are named up front — otherwise the repair fixes the parse
    // error and the wall of text survives, only to be rejected by the gate.
    const format = await checkPageFormat(existing.source);
    const structure = validatePageStructure(existing.source);
    firstPrompt = buildReformatPrompt({
      brokenSource: existing.source,
      errors: [
        ...(format.ok ? [] : format.errors),
        ...(structure.ok ? [] : structure.errors),
      ],
      generatedAtSha,
      generatedAt,
      agentId: agent.id,
      agentVersion: agent.version,
      existingPages,
    });
  } else {
    firstPrompt = buildPagePrompt({
      topic,
      type: type ?? undefined,
      generatedAtSha,
      generatedAt,
      agentId: agent.id,
      agentVersion: agent.version,
      existingPages,
      purpose: opts.purpose,
      planningBrief: opts.planningBrief,
    });
  }

  let attempt = 1;
  let source: string | null;
  let complete = false;
  let valid:
    | { ok: true; errors: string[]; frontmatterTitle?: string }
    | { ok: false; errors: string[] };

  let repositoryPathResolver: RepositoryPathResolver | null = null;
  const canonicalizeGeneratedSource = async (
    candidate: string,
  ): Promise<{ ok: true; source: string } | { ok: false; errors: string[] }> => {
    const parsed = splitPage(candidate);
    if (!parsed) return { ok: true, source: candidate };
    const hasPathCarrier = (value: unknown): boolean =>
      Array.isArray(value) &&
      value.some(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          typeof (item as { path?: unknown }).path === "string",
      );
    // Keep the resolver lazy for ordinary prose pages, but inspect both
    // parsed frontmatter and body: generated References may be present even
    // when the body has no visible Citation tag.
    if (
      !hasPathCarrier(parsed.data.references) &&
      !hasPathCarrier(parsed.data.capabilities) &&
      !parsed.body.includes("<Citation")
    ) {
      return { ok: true, source: candidate };
    }
    repositoryPathResolver ??= await createRepositoryPathResolver(
      cwd,
      opts.git ?? systemGit,
    );
    return canonicalizePageReferences(candidate, repositoryPathResolver);
  };

  try {
    if (opts.initialOutput) {
      source = opts.initialOutput.source;
      complete = opts.initialOutput.complete;
    } else {
      const r = await runOnce(firstPrompt);
      source = r.source;
      complete = r.complete;
    }
  } catch (err) {
    if (err instanceof CancelledError) {
      emit({ kind: "cancelled" });
      return { ok: false, phase: "cancelled", errors: [], attempts: attempt, message: "Cancelled" };
    }
    const message = err instanceof Error ? err.message : String(err);
    emit({ kind: "error", phase: "agent", message });
    return { ok: false, phase: "agent", errors: [message], attempts: attempt, message };
  }

  const tryValidate = async (
    src: string,
  ): Promise<{ ok: true; errors: string[]; frontmatterTitle?: string } | { ok: false; errors: string[] }> => {
    emit({ kind: "phase", phase: "validating" });
    try {
      const renderability = await checkPageRenderability(src);
      if (!renderability.ok) return renderability;
      const { frontmatter } = renderability;
      // Topic-noun title gate (ADR-0022). A runbook/how-to title fails here and
      // rides the existing one-retry (ADR-0007), so the generator self-corrects
      // long sentence-style titles instead of shipping them. Skipped on
      // reformat: repairing a page that predates the rule must not force a
      // retitle (inbound title-form cross-links would dangle).
      if (!opts.reformat) {
        const titleCheck = validateTitle(frontmatter.title);
        if (!titleCheck.ok) return { ok: false, errors: titleCheck.errors };
      }
      const completeness = validatePageCompleteness(src);
      if (!completeness.ok) return completeness;
      // Structural shape gate. Unlike the title rule above this *does* run on
      // reformat: repairing a wall of text changes no identity and dangles no
      // link, so a page that predates the rule should be fixed by the repair
      // it was sent for rather than preserved as-is.
      const structure = validatePageStructure(src);
      if (!structure.ok) return structure;
      const crossLinkErrors = validateCrossLinkTargets(
        src,
        existingMap,
        [frontmatter.title, ...(opts.knownPageTitles ?? [])],
      );
      if (crossLinkErrors.length > 0) {
        return { ok: false, errors: crossLinkErrors };
      }
      return { ok: true, errors: [], frontmatterTitle: frontmatter.title };
    } catch (err) {
      return {
        ok: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  };

  if (!source) {
    valid = { ok: false, errors: ["Could not extract MDX from agent output."] };
  } else if (!complete) {
    valid = {
      ok: false,
      errors: [
        `Agent output did not end with ${CODEWIKI_PAGE_COMPLETE}. Regenerate the complete page and place that marker after the closing MDX fence.`,
      ],
    };
  } else {
    const canonical = await canonicalizeGeneratedSource(source);
    if (!canonical.ok) {
      valid = canonical;
    } else {
      source = canonical.source;
      valid = await tryValidate(source);
    }
  }

  if (!valid.ok) {
    emit({ kind: "validation-error", attempt, errors: valid.errors });
    attempt = 2;
    const retryPrompt = buildPageRetryPrompt({
      firstPrompt,
      errors: valid.errors,
      rejectedSource: source,
    });
    try {
      const r = await runOnce(retryPrompt);
      source = r.source;
      complete = r.complete;
    } catch (err) {
      if (err instanceof CancelledError) {
        return { ok: false, phase: "cancelled", errors: [], attempts: attempt, message: "Cancelled" };
      }
      const message = err instanceof Error ? err.message : String(err);
      emit({ kind: "error", phase: "agent", message });
      return { ok: false, phase: "agent", errors: [message], attempts: attempt, message };
    }
    if (!source) {
      valid = { ok: false, errors: ["Retry: could not extract MDX from agent output."] };
    } else if (!complete) {
      valid = {
        ok: false,
        errors: [
          `Retry: agent output did not end with ${CODEWIKI_PAGE_COMPLETE}. The incomplete source was preserved but not written.`,
        ],
      };
    } else {
      const canonical = await canonicalizeGeneratedSource(source);
      if (!canonical.ok) {
        valid = canonical;
      } else {
        source = canonical.source;
        valid = await tryValidate(source);
      }
    }
  }

  if (!valid.ok || !source) {
    const errors = valid.ok ? [] : valid.errors;
    emit({
      kind: "error",
      phase: "validation",
      errors,
      preserved_source: source,
    });
    return {
      ok: false,
      phase: "validation",
      errors,
      attempts: attempt,
      preservedSource: source,
    };
  }

  emit({ kind: "phase", phase: "writing" });

  // Bootstrap Area jurisdiction is code-owned. Merge the full community with
  // whatever references the Agent authored before capture so body citations
  // remain intact and every mechanically claimed file receives its hash.
  if (type === "overview" && opts.areaFiles && opts.areaFiles.length > 0) {
    const jurisdiction = splitPage(source);
    if (jurisdiction) {
      jurisdiction.data.references = mergeFileReferences(
        jurisdiction.frontmatter.references,
        opts.areaFiles,
      );
      source = joinPage(jurisdiction.data, jurisdiction.body);
    }
  }

  // Drift capture (ADR-0002): stamp body/signature hashes for every
  // resolvable reference before the page hits disk. Best-effort — a failed
  // capture writes the page as-is and the view-time check degrades to its
  // git fallback.
  source = await captureReferenceHashes(source, cwd);

  // Stamp immutable identity (ADR-0013). On regen, reuse the existing page's
  // id so identity — and every inbound cross-link — survives the rewrite, and
  // likewise preserve its forest `parent`, `provenance` and `role`. The agent
  // does not own these fields, so any values in its MDX are overwritten; a
  // regen that didn't read them back would orphan the page (drop its parent →
  // it re-roots in the sidebar), reset provenance to "outline", and silently
  // demote a Category to an Area
  // (ADR-0032: role is stamped in code at write time, never chosen by the
  // agent, and `roleOf` infers "area" for an unstamped `overview`). An explicit
  // opt still wins (e.g. a deliberate re-parent); only an *omitted* field falls
  // back to the existing value.
  let pageId: string | undefined;
  let existingParent: string | null = null;
  let existingProvenance: Provenance | null = null;
  let existingPurpose: string | undefined;
  // `undefined` = nothing to re-stamp (a fresh page, or frontmatter too corrupt
  // to read); `null` = the existing page carried no explicit role.
  let existingRole: Role | null | undefined;
  if (opts.overwriteSlug) {
    const existing = await readPage(opts.overwriteSlug, wikiDir);
    const fm = existing ? splitPage(existing.source)?.frontmatter : undefined;
    if (fm) {
      pageId = fm.id;
      existingParent = fm.parent ?? null;
      existingProvenance = fm.provenance ?? null;
      existingPurpose = fm.purpose;
      existingRole = fm.role ?? null;
    } else if (existing) {
      // Frontmatter too corrupt for the strict parser — the reformat case.
      // Salvage identity leniently so the repaired page keeps its id (and
      // with it every inbound cross-link) instead of minting a new one.
      const salvaged = salvageIdentity(existing.source);
      pageId = salvaged.id ?? undefined;
      existingParent = salvaged.parent;
      existingProvenance = salvaged.provenance;
    }
  }
  pageId ??= newPageId();

  // Resolve the forest parent. Precedence: an explicit `parent` opt always
  // wins; on regen we preserve the page's existing parent; otherwise, when
  // auto-filing is on (the ad-hoc New-page route), infer one from this page's
  // citations (ADR-0015) so a single page joins the forest instead of landing
  // flat at the root. Falls back to null — a root — when nothing clears the bar.
  let resolvedParent: string | null;
  let autoFiledUnder: { title: string; slug: string } | null = null;
  if (opts.parent !== undefined) {
    resolvedParent = opts.parent;
  } else if (opts.overwriteSlug) {
    resolvedParent = existingParent;
  } else if (opts.autoFileParent && existingMap) {
    const fm = splitPage(source)?.frontmatter;
    const refs = fm ? referencePaths(fm) : [];
    const suggestion = pickParentByReferences(existingMap, refs, { excludeId: pageId });
    resolvedParent = suggestion?.parent ?? null;
    const parentEntry = suggestion
      ? existingMap.pages.find((p) => p.id === suggestion.parent)
      : undefined;
    if (parentEntry) autoFiledUnder = { title: parentEntry.title, slug: parentEntry.slug };
  } else {
    resolvedParent = null;
  }

  // Structural role is code-owned (ADR-0032). A fresh page is content even
  // when the agent emits `role: area`/`category`; on regen, preserve only the
  // role that was already persisted on the page. Passing null clears any
  // untrusted role on a fresh page or an existing legacy page without an
  // explicit stamp.
  source = stampIdentity(source, {
    id: pageId,
    provenance: opts.provenance ?? existingProvenance ?? "outline",
    parent: resolvedParent,
    role: opts.overwriteSlug ? (existingRole ?? null) : null,
    purpose: opts.purpose ?? existingPurpose,
  });

  // Freshness provenance is asserted by CodeWiki, not the Agent. The prompt
  // includes these fields so the Agent can produce a schema-shaped document,
  // but its values are untrusted and must never become the page's drift anchor
  // or attribution on disk (ADR-0040).
  const stamped = splitPage(source);
  if (stamped) {
    // `overview` historically infers Area when role is absent. Stamp a fresh
    // overview explicitly as content so an agent cannot mint structural Area
    // or Category status; non-overview pages safely use the absent-role content
    // default. An existing explicit `content` role is restored after
    // stampIdentity's legacy-default clearing semantics.
    if (!opts.overwriteSlug && stamped.frontmatter.type === "overview") {
      // A bootstrap Area carries an explicit jurisdiction ledger; only that
      // code-owned marker may mint the structural Area role. Other fresh
      // overviews remain ordinary content Pages.
      stamped.data.role = opts.areaFiles && opts.areaFiles.length > 0 ? "area" : "content";
    } else if (existingRole === "content") {
      stamped.data.role = "content";
    }
    stamped.data.generated_at_sha = generatedAtSha;
    stamped.data.generated_at = generatedAt;
    stamped.data.generated_by = {
      agent_id: agent.id,
      version: agent.version,
    };
    source = joinPage(stamped.data, stamped.body);
  }

  // Bind this page's cross-links to the ids already committed when generation
  // began (ADR-0013), so they survive a later rename or merge. Same-batch
  // targets are deliberately title-only until the batch publication seam can
  // reconcile them; targets absent from the map stay title-only.
  if (existingMap) source = bindCrossLinkIds(source, existingMap);

  const title = valid.frontmatterTitle ?? topic;

  // Validate the exact bytes about to be published. Reference capture,
  // identity stamping, and CrossLink id binding should preserve the body, but
  // the final acceptance seam must cover the final artifact rather than rely
  // on that implementation detail.
  const finalRenderability = await checkPageRenderability(source);
  if (!finalRenderability.ok) {
    emit({
      kind: "error",
      phase: "validation",
      errors: finalRenderability.errors,
      preserved_source: source,
    });
    return {
      ok: false,
      phase: "validation",
      errors: finalRenderability.errors,
      attempts: attempt,
      preservedSource: source,
    };
  }

  const publish = async (
    rebuildRoutingMap: boolean,
  ): Promise<Extract<GenerateResult, { ok: true }>> => {
    let written: { slug: string; path: string };
    if (opts.overwriteSlug) {
      written = await writePage(opts.overwriteSlug, source, { wikiDir, overwrite: true });
    } else {
      // resolveSlug → writePage is check-then-act: a concurrent generation
      // (batch runner runs 3 at once) can claim the slug between the two.
      // Holding the wiki lock closes that window in-process, but the MCP server
      // is a separate process, so the atomic claim and this retry stay.
      written = await (async () => {
        for (let i = 0; ; i++) {
          const slug = await resolveSlug(title, wikiDir);
          try {
            return await writePage(slug, source, { wikiDir, overwrite: false });
          } catch (err) {
            if (!(err instanceof PageExistsError) || i >= 4) throw err;
          }
        }
      })();
    }

    if (rebuildRoutingMap) {
      // Ordinary single-Page publication preserves its established best-effort
      // cache policy. Batches pass false and their outer commit awaits one map
      // rebuild after every successful sibling write.
      await writeRoutingMap(wikiDir).catch((error) => {
        reportRoutingMapRebuildFailure("generate_page publish", error, (message) => {
          emit({ kind: "error", phase: "routing-map", message });
        });
      });
    }

    const url = canonicalPageUrl({ id: pageId, title });
    emit({
      kind: "done",
      slug: written.slug,
      path: written.path,
      attempts: attempt,
      url,
      autoFiledUnder,
    });
    return {
      ok: true,
      slug: written.slug,
      path: written.path,
      url,
      attempts: attempt,
    };
  };

  if (opts.deferPublish) {
    return { ok: true, attempts: attempt, publish: () => publish(false) };
  }

  // The page write and the routing-map rebuild are ONE critical section: a
  // rebuild that scanned the directory before this page landed would publish an
  // `index.json` that omits it, and nothing self-heals that. `withWikiWrite` is
  // re-entrant, so the `writePage`/`writeRoutingMap` calls inside take no
  // further lock (ADR-0020).
  return withWikiWrite(wikiDir, () => publish(true));
}
