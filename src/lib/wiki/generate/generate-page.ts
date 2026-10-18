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

import { agentFailureDetail, isTransientAgentFailure, sleepUnlessAborted, TRANSIENT_RETRY_DELAY_MS } from "@/lib/agents/failure";
import { type Agent } from "@/lib/agents/agent";
import {
  buildPagePrompt,
  buildPageRetryPrompt,
  buildReformatPrompt,
  type ExistingPage,
} from "./prompts";
import { checkPageFormat } from "@/lib/wiki/render/format-health";
import { extractMdx } from "@/lib/wiki/citations/extract";
import {
  CODEWIKI_PAGE_COMPLETE,
  validatePageCompleteness,
} from "@/lib/wiki/render/page-completeness";
import { validatePageStructure } from "@/lib/wiki/render/page-structure";
import { validateTitle } from "@/lib/wiki/links/title-rule";
import { checkPageRenderability } from "@/lib/wiki/render/renderability";
import { joinPage, splitPage, splitPageRaw } from "@/lib/drift/frontmatter";
import { newPageId } from "@/lib/wiki/page/id";
import {
  PageRevisionConflict,
  prepare,
  publish,
  resolveAnchor,
  UNATTENDED_REWRITE_REFUSAL,
  type PageIdentity,
  type PublicationRefusal,
  type ResolvedAnchor,
} from "@/lib/wiki/publish/publication";
import type {
  CheckoutRemedyRefusal,
  MissingEvidenceConfirmation,
} from "@/lib/wiki/publish/checkout-refusal";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/citations/evidence-placement";
import { checkMonotoneCapture, confirmationMisuseMessage } from "@/lib/wiki/freshness/monotone-capture";
import {
  loadRoutingMap,
  loadOrBuildRoutingMap,
  forestNodes,
  referencePaths,
  type RoutingMap,
} from "@/lib/wiki/page/routing-map";
import { validateForest } from "@/lib/wiki/coverage/categories";
import { ancestorIds, parentIndex } from "@/lib/wiki/links/navigation-forest";
import { pickParentByReferences } from "@/lib/wiki/coverage/consolidate";
import { validateCrossLinkTargets } from "@/lib/wiki/links/crosslinks";
import { ReferenceSchema, type PageType, type Provenance, type Reference, type Role } from "@/lib/wiki/page/schema";
import type { GenEvent } from "./gen-events";
import { mayFoldUpdateExisting, type CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import { systemGit, type GitPort } from "@/lib/git";
import { canonicalPageUrl } from "@/lib/wiki/page/page-url";
import {
  canonicalizePageReferences,
  createRepositoryPathResolver,
  type RepositoryPathResolver,
} from "@/lib/repository-path";
import { mergeFileReferences } from "@/lib/wiki/citations/file-references";
import { codeWrappedCitationErrors } from "@/lib/wiki/citations/citation-references";
import { applyCodeOwnedFrontmatter } from "./generated-frontmatter";
import type { CandidateReference } from "@/lib/wiki/planning/outline-schema";
import { buildGenerationEvidence, generationEvidenceIsCurrent, type GenerationEvidence } from "./generation-evidence";
import { createGenerationTiming } from "./generation-timing";

/**
 * Thrown when the agent child exits because we sent it SIGTERM in response
 * to an abort signal. Separate from a real failure so callers can map it
 * to a "Cancelled" UI state instead of an error.
 */
class CancelledError extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

// The retry pause is shared with Page refresh; it lives beside the classifier.
export { TRANSIENT_RETRY_DELAY_MS } from "@/lib/agents/failure";

/**
 * The References a Page already carries, read item by item: a Page sent for
 * reformat is broken by definition, so one malformed entry must not discard
 * the rest (ADR-0057 keeps them through a content-preserving repair).
 */
function existingReferences(source: string): Reference[] {
  const refs = splitPageRaw(source)?.data.references;
  if (!Array.isArray(refs)) return [];
  return refs.flatMap((ref) => {
    const parsed = ReferenceSchema.safeParse(ref);
    return parsed.success ? [parsed.data] : [];
  });
}

// The event contract lives in gen-events.ts with the stream consumers;
// re-exported so the server pipeline's importers are unaffected.
export type { GenEvent, GenPhase } from "./gen-events";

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
      /**
       * Set exactly when the phase is `checkout`: Monotone capture refused the
       * regeneration's stamp (ADR-0059), and the checkout has to move before
       * this Page can be rewritten.
       */
      refusal?: CheckoutRemedyRefusal;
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
  /**
   * Who this generation acts for (ADR-0059). Required, so a new entry point
   * cannot inherit a privileged authority by omission.
   */
  authority: CallerAuthority;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), answering an
   * `evidence-missing` refusal of this Page's regeneration. Regeneration
   * only: a create replaces no evidence and is refused one. Judged before
   * the Agent is paid, and again at publication.
   */
  confirmation?: MissingEvidenceConfirmation;
  /** How this page was created (ADR-0014). Defaults to "outline". */
  provenance?: Provenance;
  /** Forest parent id (ADR-0013). Create target; regen may repeat, never move it. */
  parent?: string | null;
  /** Approved one-line Page purpose; stamped by CodeWiki after validation. */
  purpose?: string;
  /** Bounded hierarchy-aware context prepared by lifecycle-aware Planning. */
  planningBrief?: string;
  candidateReferences?: readonly CandidateReference[];
  targetFiles?: readonly string[];
  /** Defaults on; disable for controlled baseline measurements. */
  reuseSourceEvidence?: boolean;
  /** Private first-attempt evidence supplied by grouped generation. */
  initialEvidence?: GenerationEvidence;
  parentTimingId?: string;
  /**
   * Auto-file under a parent inferred from this page's citations (ADR-0015)
   * when no explicit `parent` is given and this isn't a regen. Set by the
   * ad-hoc New-page route so single pages join the forest instead of landing
   * flat; left off by the outline batch, whose forest is built by the first
   * consolidation.
   */
  autoFileParent?: boolean;
  /**
   * A **Freshness anchor** minted earlier by Publication's `resolveAnchor`.
   * Grouped generation resolves one for a whole group so every Page it produces
   * is stamped with the commit the Agent actually read. Unforgeable by
   * construction (ADR-0047): a caller may carry an anchor, never invent one.
   */
  anchor?: ResolvedAnchor;
  /** Abort signal to cancel mid-run. The agent's child is SIGTERMed. */
  abortSignal?: AbortSignal;
  /** Event callback for progress/log/done/error. Always called sequentially. */
  onEvent?: (event: GenEvent) => void;
  /** Git seam for the `generated_at_sha` stamp; tests inject a fake. */
  git?: GitPort;
  /** Pause before the single transient-failure retry; tests shorten it. */
  transientRetryDelayMs?: number;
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
 * The claimed target of an in-place regeneration: one read of the existing
 * Page, taken under the wiki write lock (COD-174).
 *
 * It used to be three separate reads — parent validation, the reformat prompt,
 * and identity re-stamping each opened the file again — so a concurrent write
 * landing between them could have the parent checked against one revision and
 * the id salvaged from another. One snapshot answers all three.
 */
export type RegenTarget = {
  slug: string;
  /** The Page as it stood when the regeneration claimed it. */
  source: string;
  id: string | undefined;
  parent: string | null;
  provenance: Provenance | null;
  purpose: string | undefined;
  /** `undefined` ⇒ nothing to re-stamp; `null` ⇒ no explicit role persisted. */
  role: Role | null | undefined;
};

/** Options the regeneration operation hands the shared engine. */
export type RegenExecutionOptions = GenerateExecutionOptions & {
  target: RegenTarget;
  /**
   * Format repair for a malformed Page. Instead of researching the topic
   * afresh, the prompt feeds the claimed source back with its validation
   * errors and asks for a format-only repair that preserves the content. The
   * title gate (ADR-0022) is skipped — a repair must not force a retitle on a
   * Page that predates the rule.
   */
  reformat?: boolean;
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

  // The shared bounded walk (COD-199) stops at a root, a dangling parent, or
  // the first repeated id; which of the three ended it is read off the top of
  // the chain, so the cycle and missing-ancestor refusals stay distinct.
  const parents = parentIndex(map.pages);
  const chain = ancestorIds(parents, parent.id);
  const above = parents.get(chain.at(-1) ?? parent.id) ?? null;
  if (above !== null) {
    return [
      parents.has(above)
        ? `Parent "${parentId}" is structurally invalid: its ancestor chain contains a cycle.`
        : `Parent "${parentId}" is structurally invalid: ancestor "${above}" is missing from the routing map.`,
    ];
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
  target: RegenTarget | null,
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

  if (target && opts.parent !== target.parent) {
    errors.push(
      `Cannot change parent during regeneration: requested ${opts.parent ?? "no parent"}, ` +
        `but page "${target.slug}" persists ${target.parent ?? "no parent"}. ` +
        "Re-parenting belongs to Consolidation.",
    );
  }
  return errors;
}

/**
 * Author a **new** Page. It cannot touch an existing one: there is no flag that
 * turns this into an overwrite, because that was a different job wearing the
 * same name (COD-174). Regeneration is {@link regeneratePage}.
 */
export function generatePage(
  opts: GenerateOptions & { deferPublish: true },
): Promise<GenerateExecutionResult>;
export function generatePage(opts: GenerateOptions): Promise<GenerateResult>;
export async function generatePage(
  opts: GenerateExecutionOptions,
): Promise<GenerateExecutionResult> {
  return _runRegeneration(opts, null);
}

/**
 * The shared engine. Not for direct use: `generatePage` authors a new Page and
 * `regeneratePage` (`regenerate-page.ts`) replaces a claimed one — those are
 * the two jobs, and this is what they have in common.
 */
export async function _runRegeneration(
  opts: GenerateExecutionOptions,
  target: RegenTarget | null,
  reformat = false,
): Promise<GenerateExecutionResult> {
  const timing = createGenerationTiming({ wikiDir: opts.wikiDir, agent: opts.agent, parentId: opts.parentTimingId,
    onTiming: (event) => opts.onEvent?.({ kind: "timing", ...event }) });
  try {
    const result = await runGenerationEngine(opts, target, reformat, timing);
    if (result.ok && "publish" in result) {
      await timing.finish("prepared");
      return { ...result, publish: async () => {
        try { const written = await result.publish(); await timing.finish("completed"); return written; }
        catch (error) { await timing.finish("failed"); throw error; }
      } };
    }
    await timing.finish(result.ok ? "completed" : result.phase === "cancelled" ? "cancelled" : "failed");
    return result;
  } catch (error) {
    await timing.finish(opts.abortSignal?.aborted ? "cancelled" : "failed");
    if (opts.abortSignal?.aborted) {
      opts.onEvent?.({ kind: "cancelled" });
      return { ok: false, phase: "cancelled", errors: [], attempts: 0, message: "Cancelled" };
    }
    throw error;
  }
}

/**
 * The event phase a Publication refusal reports under, one per remedy:
 *
 * - `checkout`: Monotone capture refused the stamp (ADR-0059), so the
 *   checkout has to move (pull, fetch full history, or fetch before a
 *   human confirms missing evidence);
 * - `forbidden`: the caller's authority may not take this write;
 * - `validation`: the content, or an Unattended run's unclean cited paths,
 *   which the caller fixes and resubmits;
 * - `trunk`: where HEAD sits or how the trunk is configured, fixed by moving
 *   the checkout or correcting the policy;
 * - `git`: git could not answer, and retrying may clear it.
 *
 * Exhaustive, so a refusal code added to Publication cannot fall silently
 * into another remedy's phase.
 */
function refusalPhase(
  code: PublicationRefusal["code"],
): "checkout" | "forbidden" | "validation" | "trunk" | "git" {
  switch (code) {
    case "checkout-behind":
    case "shallow-history":
    case "evidence-missing":
      return "checkout";
    case "forbidden":
      return "forbidden";
    case "invalid":
    case "unclean-source":
      return "validation";
    case "off-trunk":
    case "configuration":
      return "trunk";
    case "anchor-unavailable":
      return "git";
  }
}

/**
 * Judge an in-place regeneration's stamp before its Agent is paid (ADR-0059):
 * Monotone capture refuses a stamp that would move the Page's evidence behind
 * what the Page on disk already holds, and a regeneration refused for that at
 * publication would have spent a whole Agent run for nothing. The prior is
 * the claimed Page ({@link RegenTarget.source}); publication judges it again,
 * and refuses to write once the Page has moved on since the claim.
 *
 * A create has no prior, so it has nothing to judge. Null when the
 * regeneration may go ahead.
 */
async function monotoneRefusal(
  target: RegenTarget,
  judged: { anchor: ResolvedAnchor; placement: EvidencePlacement | null },
  opts: Pick<GenerateExecutionOptions, "authority" | "cwd" | "wikiDir" | "git" | "confirmation">,
): Promise<Extract<GenerateResult, { ok: false }> | null> {
  const placement =
    judged.placement ??
    // A carried anchor brings no placement; judge the clone as it is now.
    (await openEvidencePlacement(
      { cwd: opts.cwd, wikiDir: opts.wikiDir },
      { git: opts.git ?? systemGit, mode: "write" },
    ));
  const monotone = await checkMonotoneCapture({
    prior: target.source,
    stamp: judged.anchor.full,
    placement,
    authority: opts.authority,
    ...(opts.git ? { git: opts.git } : {}),
    ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
  });
  if (monotone.ok) return null;
  const { refusal } = monotone;
  const { message } = refusal;
  if (
    refusal.code === "invalid" ||
    refusal.code === "anchor-unavailable" ||
    refusal.code === "forbidden"
  ) {
    return { ok: false, phase: refusalPhase(refusal.code), errors: [message], attempts: 0, message };
  }
  return { ok: false, phase: "checkout", refusal, errors: [], attempts: 0, message };
}

async function runGenerationEngine(
  opts: GenerateExecutionOptions,
  target: RegenTarget | null,
  reformat: boolean,
  timing: ReturnType<typeof createGenerationTiming>,
): Promise<GenerateExecutionResult> {
  const { agent, topic, cwd, wikiDir, abortSignal, onEvent } = opts;
  const emit = (e: GenEvent) => onEvent?.(e);

  // ADR-0059: an Unattended run may create Pages but never rewrite one. Its
  // regeneration is refused before git is asked anything, as prepare orders
  // the same check, and long before an Agent is paid for bytes prepare would
  // refuse.
  if (target && !mayFoldUpdateExisting(opts.authority)) {
    const message = UNATTENDED_REWRITE_REFUSAL;
    emit({ kind: "error", phase: "forbidden", message });
    return { ok: false, phase: "forbidden", errors: [message], attempts: 0, message };
  }
  // A Missing-evidence confirmation answers a refused rewrite of a Page on
  // disk (ADR-0059). A create replaces no evidence, so one arriving here is
  // a caller error, refused before git is asked or an Agent paid.
  if (!target && opts.confirmation) {
    const message = confirmationMisuseMessage("create");
    emit({ kind: "error", phase: "validation", message });
    return { ok: false, phase: "validation", errors: [message], attempts: 0, message };
  }

  // Resolve the Freshness anchor before spawning anything (ADR-0040/0047): a
  // write that will be refused for sitting off the Trunk must not cost an Agent
  // run first. The anchor stamped at publication is this one, not a re-read —
  // the Page describes the commit the Agent actually saw.
  let anchor: ResolvedAnchor;
  let anchorPlacement: EvidencePlacement | null = null;
  if (opts.anchor) {
    anchor = opts.anchor;
  } else {
    const resolved = await timing.measure("anchor", () =>
      resolveAnchor({ cwd, wikiDir, git: opts.git, authority: opts.authority }),
    );
    if (!resolved.ok) {
      const phase = refusalPhase(resolved.code);
      const message = resolved.errors.join(" ");
      // A shallow Wiki repository clone cannot verify code.root
      // (ADR-0059:27): a Checkout remedy, carried as I6's refusals are.
      const refusal = resolved.code === "shallow-history" ? resolved.refusal : undefined;
      emit({ kind: "error", phase, message, ...(refusal ? { refusal } : {}) });
      return refusal
        ? { ok: false, phase, refusal, errors: [], attempts: 0, message }
        : { ok: false, phase, errors: resolved.errors, attempts: 0, message };
    }
    anchor = resolved.anchor;
    anchorPlacement = resolved.placement;
  }

  // Monotone capture, for the same reason: a regeneration whose stamp would
  // move the Page's evidence backward is refused before its Agent is paid.
  if (target) {
    const refused = await timing.measure("anchor", () =>
      monotoneRefusal(target, { anchor, placement: anchorPlacement }, opts),
    );
    if (refused) {
      emit({
        kind: "error",
        phase: refused.phase,
        message: refused.message,
        ...(refused.refusal ? { refusal: refused.refusal } : {}),
      });
      return refused;
    }
  }
  const generatedAtSha = anchor.sha;
  const generatedAt = anchor.at;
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
    ...(target ? { overwriteSlug: target.slug } : {}),
  });

  let invocationAttempt = opts.initialOutput ? 1 : 0;
  const runOnce = async (
    prompt: string,
  ): Promise<{
    source: string | null;
    complete: boolean;
    rawStdout: string;
    code: number | null;
  }> => {
    const invokeOnce = async () => {
      emit({ kind: "phase", phase: "spawning" });
      const currentAttempt = ++invocationAttempt;
      const result = await timing.measure("model", () => agent.invoke(prompt, {
        onTiming: (event) => timing.record({ ...event, attempt: currentAttempt }),
        cwd,
        signal: abortSignal,
        attribution: { stage: "generation", unit: target?.slug ?? topic },
        onChunk: (chunk) => {
          emit({ kind: "agent-stdout", data: chunk });
        },
      }), currentAttempt);
      if (result.stderr) emit({ kind: "agent-stderr", data: result.stderr });
      emit({ kind: "phase", phase: "agent-exited", code: result.code });
      return result;
    };
    let { stdout, stderr, code, invocation } = await invokeOnce();
    // ADR-0007: a busy provider or dropped transport gets one more attempt
    // after a pause, separate from the validation retry. Anything else (a
    // crashed Agent, an exhausted quota) is final.
    if (code !== 0 && !abortSignal?.aborted && isTransientAgentFailure({ stdout, stderr, code, invocation })) {
      const delayMs = opts.transientRetryDelayMs ?? TRANSIENT_RETRY_DELAY_MS;
      emit({ kind: "agent-stderr", data: `CodeWiki: transient Agent failure (${agentFailureDetail({ stdout, stderr }) ?? `exit ${code}`}); retrying once in ${Math.round(delayMs / 1000)}s.\n` });
      await sleepUnlessAborted(delayMs, abortSignal);
      if (abortSignal?.aborted) throw new CancelledError();
      ({ stdout, stderr, code, invocation } = await invokeOnce());
    }
    if (code !== 0) {
      // Exit 143 (= 128 + SIGTERM) is the signal we send when we cancel.
      // Map it to "Cancelled" rather than reporting it as an agent failure
      // — otherwise a clean cancel surfaces as a scary error to the user.
      if (abortSignal?.aborted || code === 143) {
        throw new CancelledError();
      }
      // The CLI prints provider errors to stdout, so the reason is picked
      // from whichever stream carried it rather than assumed to be stderr.
      const detail = agentFailureDetail({ stdout, stderr });
      throw new Error(
        `Agent exited with non-zero code ${code}${detail ? `: ${detail}` : ""}`,
      );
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
        .filter((p) => p.slug !== target?.slug)
        .map((p) => ({ title: p.title, type: p.type, purpose: p.purpose }))
    : [];

  const parentErrors = await validateParentRequest(opts, existingMap, wikiDir, target);
  if (parentErrors.length > 0) {
    emit({ kind: "error", phase: "validation", errors: parentErrors });
    return {
      ok: false,
      phase: "validation",
      errors: parentErrors,
      attempts: 0,
    };
  }

  const reuse = opts.reuseSourceEvidence ?? process.env.CODEWIKI_GENERATION_EVIDENCE !== "0";
  const evidence = opts.initialEvidence ?? await timing.measure("source-evidence", () => buildGenerationEvidence({
    cwd, signal: abortSignal,
    references: reuse && !target ? opts.candidateReferences : undefined,
    targetFiles: reuse && !target ? opts.targetFiles : undefined,
  }));
  timing.evidence(evidence);
  let firstPrompt: string;
  if (reformat && target) {
    // The subject of a reformat is the broken file itself, not the topic — the
    // source claimed under the lock, so the repair sees exactly the revision
    // whose identity it will preserve.
    // `checkPageFormat` answers "would this still render?"; structure answers
    // "is it still scannable?". A page can fail the second while passing the
    // first, so both are named up front — otherwise the repair fixes the parse
    // error and the wall of text survives, only to be rejected by the gate.
    const format = await checkPageFormat(target.source);
    const structure = validatePageStructure(target.source);
    firstPrompt = buildReformatPrompt({
      brokenSource: target.source,
      errors: [
        ...(format.ok ? [] : format.errors),
        ...(structure.ok ? [] : structure.errors),
      ],
      existingPages,
    });
  } else {
    firstPrompt = buildPagePrompt({
      topic,
      type: type ?? undefined,
      existingPages,
      purpose: opts.purpose,
      planningBrief: opts.planningBrief,
      sourceEvidence: evidence.prompt,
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
    const resolver = (repositoryPathResolver ??= await createRepositoryPathResolver(
      cwd,
      opts.git ?? systemGit,
    ));
    // A backticked Citation derives no Reference; reject it alongside any
    // canonicalization error so one retry repairs both.
    const wrapped = await codeWrappedCitationErrors(parsed.body, cwd, async () => resolver);
    const canonical = await canonicalizePageReferences(candidate, resolver);
    if (wrapped.length === 0) return canonical;
    return { ok: false, errors: [...wrapped, ...(canonical.ok ? [] : canonical.errors)] };
  };

  // The Agent writes prose, citations and capabilities; CodeWiki computes the
  // rest (ADR-0057). Stamping precedes canonicalization because both it and
  // validation read schema-checked frontmatter, and the schema requires the
  // `generated_at_sha` the Agent no longer writes.
  const preserveReferences = reformat && target ? existingReferences(target.source) : [];
  const codeOwnedThenCanonical = async (
    candidate: string,
  ): Promise<{ ok: true; source: string } | { ok: false; errors: string[] }> => {
    const stamped = applyCodeOwnedFrontmatter(candidate, {
      generatedAtSha,
      generatedAt,
      agentId: agent.id,
      agentVersion: agent.version,
      preserveReferences,
    });
    return stamped.ok ? canonicalizeGeneratedSource(stamped.source) : stamped;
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
      if (!reformat) {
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
    const canonical = await timing.measure("references", () => codeOwnedThenCanonical(source!), attempt);
    if (!canonical.ok) {
      valid = canonical;
    } else {
      source = canonical.source;
      valid = await timing.measure("validation", () => tryValidate(source!), attempt);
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
      const canonical = await timing.measure("references", () => codeOwnedThenCanonical(source!), attempt);
      if (!canonical.ok) {
        valid = canonical;
      } else {
        source = canonical.source;
        valid = await timing.measure("validation", () => tryValidate(source!), attempt);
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

  // Resolve immutable identity (ADR-0013). On regen, reuse the existing page's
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
  // All of it comes from the one claimed snapshot, so the identity re-stamped
  // here is the identity the parent check and the repair prompt both saw.
  const pageId = target?.id ?? newPageId();
  const existingParent = target?.parent ?? null;
  const existingProvenance = target?.provenance ?? null;
  const existingPurpose = target?.purpose;
  const existingRole = target?.role;

  // Resolve the forest parent. Precedence: an explicit `parent` opt always
  // wins; on regen we preserve the page's existing parent; otherwise, when
  // auto-filing is on (the ad-hoc New-page route), infer one from this page's
  // citations (ADR-0015) so a single page joins the forest instead of landing
  // flat at the root. Falls back to null — a root — when nothing clears the bar.
  let resolvedParent: string | null;
  let autoFiledUnder: { title: string; slug: string } | null = null;
  if (opts.parent !== undefined) {
    resolvedParent = opts.parent;
  } else if (target) {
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

  // Structural role is code-owned (ADR-0032). A fresh page is content even when
  // the agent emits `role: area`/`category`; on regen, preserve only the role
  // that was already persisted. A bootstrap Area carries an explicit
  // jurisdiction ledger, and only that code-owned marker may mint Area status.
  //
  // This branches on the type the Agent actually *emitted*, never the one the
  // caller requested: they routinely differ — Expansion passes no type at all —
  // and an `overview` whose role is left implicit infers Area. Asking about
  // `opts.type` here would let an Agent mint structural Area status simply by
  // writing `type: overview` into a page nobody asked to be an overview.
  // This branches on the type the Agent actually *emitted*, never the one the
  // caller requested: they routinely differ — Expansion passes no type at all —
  // and an `overview` whose role is left implicit infers Area. Asking about
  // `opts.type` here would let an Agent mint structural Area status simply by
  // writing `type: overview` into a page nobody asked to be an overview.
  const emittedType = splitPage(source)?.frontmatter.type ?? type;
  const role: Role | null = target
    ? (existingRole ?? null)
    : emittedType === "overview" && opts.areaFiles && opts.areaFiles.length > 0
      ? "area"
      : "content";

  const identity: PageIdentity = {
    id: pageId,
    provenance: opts.provenance ?? existingProvenance ?? "outline",
    parent: resolvedParent,
    role,
    purpose: opts.purpose ?? existingPurpose,
    generatedBy: { agent_id: agent.id, version: agent.version },
  };

  // Publication owns the rest: identity and Freshness stamping, drift capture,
  // CrossLink id binding against the map generation began with, and the
  // acceptance gate over the exact bytes to be published (ADR-0047). The
  // Agent's own values for those fields are untrusted and overwritten.
  if (!(await timing.measure("evidence-check", () => generationEvidenceIsCurrent(cwd, evidence)))) {
    const message = "Source evidence changed during generation. Nothing was published; regenerate with current source.";
    emit({ kind: "error", phase: "evidence", message });
    return { ok: false, phase: "evidence", errors: [message], message, attempts: attempt, preservedSource: source };
  }
  const prepared = await timing.measure("prepare-publication", () => prepare({
    intent: target
      ? { kind: "regen-in-place", identity }
      : { kind: "generate", identity },
    source,
    // A regeneration is judged against the Page it claimed (ADR-0059,
    // Monotone capture), and publish() refuses it if that Page has moved on
    // since; a fresh Page has nothing on disk to judge.
    prior: target?.source ?? null,
    cwd,
    wikiDir,
    slug: target?.slug ?? null,
    map: existingMap,
    anchor,
    authority: opts.authority,
    ...(target && opts.confirmation ? { confirmation: opts.confirmation } : {}),
    git: opts.git,
  }));
  if (!prepared.ok) {
    const phase = refusalPhase(prepared.code);
    emit({
      kind: "error",
      phase,
      errors: prepared.errors,
      preserved_source: source,
      ...(prepared.refusal ? { refusal: prepared.refusal } : {}),
    });
    return {
      ok: false,
      phase,
      errors: prepared.errors,
      attempts: attempt,
      preservedSource: source,
      ...(prepared.refusal ? { refusal: prepared.refusal } : {}),
    };
  }

  const title = prepared.page.title || (valid.frontmatterTitle ?? topic);

  const publishPage = async (
    rebuildRoutingMap: boolean,
  ): Promise<Extract<GenerateResult, { ok: true }>> => {
    if (!(await timing.measure("evidence-check", () => generationEvidenceIsCurrent(cwd, evidence)))) {
      throw new Error("Source evidence changed before publication. Regenerate with current source.");
    }
    const written = await timing.measure("publish", () => publish(prepared.page, {
      wikiDir,
      rebuildRoutingMap,
      context: "generate_page publish",
      onRebuildFailure: (message) => {
        emit({ kind: "error", phase: "routing-map", message });
      },
    }));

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
    // Only outline batching defers, and only creates: a prior-less Page gives
    // publish() no revision to find moved, and the batch reports any throw.
    return { ok: true, attempts: attempt, publish: () => publishPage(false) };
  }
  try {
    return await publishPage(true);
  } catch (error) {
    if (!(error instanceof PageRevisionConflict)) throw error;
    // The claimed Page was rewritten while the Agent worked: publication
    // re-read it under its lock and wrote nothing, so everything this run
    // decided from the claim, Monotone capture included, is about a Page
    // that no longer exists. The concurrent bytes stay.
    const message =
      "The Page changed while it was being regenerated; nothing was written. Regenerate again.";
    emit({ kind: "error", phase: "conflict", message });
    return {
      ok: false,
      phase: "conflict",
      errors: [message],
      attempts: attempt,
      message,
      preservedSource: source,
    };
  }
}
