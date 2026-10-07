/**
 * **Impact analysis** for diff refresh (COD-210): given what a change did to
 * the source, decide which Pages to refresh, and explain every decision before
 * any Agent runs.
 *
 * Three policies, each a superset of the evidence the previous one reads:
 *
 * - `file`: every Page citing a changed file. The broadest selection, and the
 *   conservative fallback.
 * - `symbol`: Pages the per-symbol drift check calls stale, broken or unknown
 *   (ADR-0002). A Page citing a changed file whose cited symbols did not change
 *   is excluded, with that reason.
 * - `expanded`: `symbol`, plus Pages citing a file that *imports* a changed
 *   file and uses one of its changed or removed symbols. These are Pages whose
 *   own citations are byte-identical, but which describe code whose behavior
 *   moved underneath them. Depth, edge kinds, confidence and ceilings are
 *   explicit configuration.
 *
 * The default favors missing nothing: `expanded`, and whenever the analysis
 * is incomplete (an unsupported language, no import graph, too many changes,
 * too many candidates), the plan falls back to `file` for everything it
 * cannot judge and says why. Optimization is only worth having once false
 * negatives are visible, and the evaluation (`scripts/bench-impact.ts`)
 * measures exactly that.
 *
 * Pure: the I/O half (`impact-io.ts`) gathers changes, Pages, drift verdicts
 * and import edges; this module only decides.
 */

import { createHash } from "node:crypto";

export const IMPACT_POLICY_VERSION = 1;

export type ImpactMode = "file" | "symbol" | "expanded";
export type ImpactEdgeKind = "import";
export type ImpactPropagation = "direct" | "closure";

export type ImpactPolicy = {
  mode: ImpactMode;
  /** Import hops followed from a changed file in `expanded` mode: 1 or 2. */
  depth: number;
  /**
   * How a change travels through an importer. `direct`: a cited declaration
   * is reached only when its own body names a changed symbol, and the next
   * hop looks for those same names. `closure`: also when it reaches one
   * through the importer's other declarations (`buildCoverageReport` calls
   * `buildCoverageGraph`, which calls the changed `importGraphContentIdentity`),
   * and the next hop looks for the importer's declarations the change reached.
   */
  propagation: ImpactPropagation;
  edgeKinds: ImpactEdgeKind[];
  /** Dependency candidates below this confidence are excluded, not selected. */
  minConfidence: number;
  /** Past this many changed files, the analysis is not attempted. */
  maxChangedFiles: number;
  /** Past this many dependency-expanded Pages, the plan falls back to `file`. */
  maxExpandedPages: number;
  /** Planning estimate of input tokens one Page refresh costs. */
  tokensPerPage: number;
  /**
   * Revalidate, rather than refresh, a Page that is stale only through noise:
   * every stale Reference names a declaration whose code did not change
   * (a comment edit, or a container whose change belongs to a member the Page
   * neither cites nor names). Off by default: the drift verdict is the
   * authority, and a skipped refresh must be earned by evidence.
   */
  revalidateNoise: boolean;
  /**
   * What happens to a Page only the expansion reached. `refresh` selects it.
   * `review` lists it for a person instead: its own citations still hash the
   * same, so a Refresh would be shown no changed evidence and refuse it
   * (`prepareRefresh`), and the replay study found such Pages mostly
   * unaffected. Reviewing costs no Agent call and still surfaces the rare
   * Page a dependency did change.
   */
  dependencies: "refresh" | "review";
};

/**
 * The production default, chosen by the 21-case replay study (ADR-0068): it
 * refreshes about what `symbol` does and lists for review the one affected
 * Page every refresh policy missed. Depth 2 doubled the review list and
 * caught nothing more. `tokensPerPage` is the COD-211 baseline diff run's
 * mean input, 94.8k tokens over 2 refreshed Pages.
 */
export const DEFAULT_IMPACT_POLICY: Readonly<ImpactPolicy> = Object.freeze({
  mode: "expanded",
  depth: 1,
  propagation: "closure",
  edgeKinds: ["import" as const],
  minConfidence: 0.5,
  maxChangedFiles: 200,
  maxExpandedPages: 20,
  tokensPerPage: 47_000,
  revalidateNoise: false,
  dependencies: "review",
});

export function resolveImpactPolicy(overrides: Partial<ImpactPolicy> = {}): ImpactPolicy {
  const base = DEFAULT_IMPACT_POLICY;
  const whole = (value: number | undefined, fallback: number, min: number, max = Infinity) =>
    value !== undefined && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
  return {
    mode: overrides.mode ?? base.mode,
    depth: whole(overrides.depth, base.depth, 1, 2),
    propagation: overrides.propagation ?? base.propagation,
    edgeKinds: overrides.edgeKinds ? [...overrides.edgeKinds] : [...base.edgeKinds],
    minConfidence:
      overrides.minConfidence !== undefined && Number.isFinite(overrides.minConfidence)
        ? Math.min(1, Math.max(0, overrides.minConfidence))
        : base.minConfidence,
    maxChangedFiles: whole(overrides.maxChangedFiles, base.maxChangedFiles, 1),
    maxExpandedPages: whole(overrides.maxExpandedPages, base.maxExpandedPages, 0),
    tokensPerPage: whole(overrides.tokensPerPage, base.tokensPerPage, 0),
    revalidateNoise: overrides.revalidateNoise ?? base.revalidateNoise,
    dependencies: overrides.dependencies ?? base.dependencies,
  };
}

/** What one file's change did, symbol by symbol. */
export type ChangedFile = {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** The path before a rename. */
  oldPath?: string;
  /**
   * Declarations whose text changed, appeared, or disappeared; null when the
   * file's language has no grammar, so the change cannot be judged per symbol.
   */
  symbols: { changed: string[]; added: string[]; removed: string[] } | null;
};

export type DirectState = "fresh" | "stale" | "broken" | "unknown";

export type ImpactPage = {
  slug: string;
  id: string | null;
  /** The files the Page cites, and the symbol of each symbol Reference. */
  refs: { path: string; symbol?: string }[];
  /** The per-symbol drift verdict over its References to changed files; null when it cites none. */
  direct: DirectState | null;
  /** The References the drift check called stale or broken, when it ran. */
  staleRefs?: { path: string; symbol?: string }[];
  /** Changed, removed or added names that the Page's body mentions in prose. */
  mentions?: string[];
};

/**
 * Who imports a file, at the post-change revision, and which names each
 * importer's text mentions. `null` means the graph is unavailable.
 */
export type ImporterMap = ReadonlyMap<string, readonly Importer[]> | null;
export type Importer = {
  path: string;
  /** Names from the imported file's changed or removed symbols that this importer mentions. */
  mentions: string[];
  /**
   * Per cited symbol in the importer, the changed names its declaration body
   * mentions. Absent symbols were not resolved.
   */
  symbolMentions?: Readonly<Record<string, string[]>>;
  /**
   * Per cited symbol, the changed names that reach its declaration directly
   * or through the importer's other declarations (`closure` propagation).
   */
  symbolReach?: Readonly<Record<string, string[]>>;
  /** The importer's own declarations a changed name reaches, which the next hop looks for. */
  affected?: string[];
};

export type ImpactReason =
  | "direct-file"
  | "direct-stale"
  | "direct-broken"
  | "direct-unknown"
  | "dependency"
  | "fallback-unsupported"
  | "fallback-broad"
  | "noise-revalidate";

export type ImpactEvidence = {
  /** The changed file the chain starts from. */
  changedPath: string;
  /** The changed or removed symbols the chain carries, when known. */
  symbols?: string[];
  /** The importer the Page cites, for a dependency. */
  importer?: string;
  depth: number;
};

export type SelectedPage = {
  slug: string;
  id: string | null;
  reason: ImpactReason;
  confidence: number;
  evidence: ImpactEvidence[];
  /** Stale only through noise (see {@link ImpactPolicy.revalidateNoise}); refreshed anyway under the default. */
  noise?: true;
};

export type ExcludedPage = {
  slug: string;
  id: string | null;
  reason: "direct-fresh" | "below-confidence" | "imports-only-unchanged";
  confidence: number;
  evidence: ImpactEvidence[];
};

export type ImpactFallback =
  | "too-many-changes"
  | "graph-unavailable"
  | "over-expansion-ceiling";

export type ImpactPlan = {
  version: typeof IMPACT_POLICY_VERSION;
  /** sha256 over the plan, so equal ids mean equal decisions. */
  planId: string;
  policy: ImpactPolicy;
  revision: { before: string; after: string };
  changed: { files: number; withSymbols: number; unsupported: string[] };
  selected: SelectedPage[];
  excluded: ExcludedPage[];
  /** Pages to revalidate without an Agent: stale only through noise, under `revalidateNoise`. */
  revalidate: SelectedPage[];
  /** Pages for a person to review: reached only through a dependency, under `dependencies: "review"`. */
  review: SelectedPage[];
  fallback: ImpactFallback | null;
  estimate: {
    agentCalls: number;
    inputTokens: number;
    /** Against `file`, the broadest selection; negative when expansion costs more. */
    agentCallsAvoided: number;
    inputTokensAvoided: number;
  };
  /** What the plan could not see, in words a reviewer can check. */
  uncertainty: string[];
};

function compareSlugs(a: { slug: string }, b: { slug: string }): number {
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

function citedPaths(page: ImpactPage): Set<string> {
  return new Set(page.refs.map((ref) => ref.path));
}

/** The Pages citing any of `paths`, keyed by slug. */
function citing(pages: readonly ImpactPage[], paths: ReadonlySet<string>): ImpactPage[] {
  return pages.filter((page) => page.refs.some((ref) => paths.has(ref.path)));
}

function changedNames(file: ChangedFile): string[] {
  return file.symbols ? [...new Set([...file.symbols.changed, ...file.symbols.removed])].sort() : [];
}

function bareName(symbol: string): string {
  return symbol.includes(".") ? symbol.slice(symbol.lastIndexOf(".") + 1) : symbol;
}

/**
 * Whether a stale Page is stale only through noise: every stale Reference is
 * a symbol in a changed file whose own code did not change, and the Page's
 * prose names none of the declarations that did. Broken is never noise.
 */
export function staleOnlyThroughNoise(page: ImpactPage, changes: readonly ChangedFile[]): boolean {
  if (page.direct !== "stale" || !page.staleRefs?.length || page.mentions?.length) return false;
  return page.staleRefs.every((ref) => {
    if (ref.symbol === undefined) return false;
    const change = changes.find((c) => c.path === ref.path || c.oldPath === ref.path);
    if (!change?.symbols) return false;
    const touched = new Set([...change.symbols.changed, ...change.symbols.removed, ...change.symbols.added]);
    return !touched.has(bareName(ref.symbol)) && !touched.has(ref.symbol);
  });
}

/** The confidence of an importer that mentions none of the changed names. */
const IMPORTS_ONLY_UNCHANGED = 0.1;

/**
 * How sure a dependency is that one Reference describes code the change
 * reached, before the hop discount:
 *
 * - 1: a cited declaration whose body uses a changed name;
 * - 0.75: a whole-file or line Reference to an importer that uses one;
 * - 0.5: a cited declaration the analysis could not resolve, in an importer
 *   that uses one;
 * - 0.25: cited declarations that resolve and use none of the changed names;
 * - 0.1: an importer that uses none of them at all.
 */
function refConfidence(
  ref: { symbol?: string },
  importer: Importer,
  used: readonly string[],
  propagation: ImpactPropagation,
): number {
  if (!used.length) return IMPORTS_ONLY_UNCHANGED;
  if (ref.symbol === undefined) return 0.75;
  const mentioned =
    propagation === "closure"
      ? (importer.symbolReach?.[ref.symbol] ?? importer.symbolMentions?.[ref.symbol])
      : importer.symbolMentions?.[ref.symbol];
  if (mentioned === undefined) return 0.5;
  return mentioned.some((name) => used.includes(name)) ? 1 : 0.25;
}

/**
 * Plan a diff refresh. Every Page that cites a changed file, or that the
 * expansion reaches, ends up either selected or excluded, with a reason and
 * the evidence chain.
 */
export function planImpact(input: {
  revision: { before: string; after: string };
  changes: readonly ChangedFile[];
  pages: readonly ImpactPage[];
  importers: ImporterMap;
  policy?: Partial<ImpactPolicy>;
}): ImpactPlan {
  const policy = resolveImpactPolicy(input.policy);
  const changes = [...input.changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const changedPaths = new Set(changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])));
  const unsupported = changes.filter((c) => c.symbols === null).map((c) => c.path);
  const unsupportedPaths = new Set(
    changes.filter((c) => c.symbols === null).flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])),
  );
  const uncertainty: string[] = [];

  const direct = citing(input.pages, changedPaths).sort(compareSlugs);
  const evidenceFor = (page: ImpactPage): ImpactEvidence[] => {
    const cited = citedPaths(page);
    return changes
      .filter((c) => cited.has(c.path) || (c.oldPath !== undefined && cited.has(c.oldPath)))
      .map((c) => ({
        changedPath: c.path,
        ...(c.symbols ? { symbols: changedNames(c) } : {}),
        depth: 0,
      }));
  };
  const fileSelection = (reason: ImpactReason): SelectedPage[] =>
    direct.map((page) => ({ slug: page.slug, id: page.id, reason, confidence: 1, evidence: evidenceFor(page) }));

  const revalidate: SelectedPage[] = [];
  const review: SelectedPage[] = [];
  const finish = (selected: SelectedPage[], excluded: ExcludedPage[], fallback: ImpactFallback | null): ImpactPlan => {
    selected.sort(compareSlugs);
    excluded.sort(compareSlugs);
    revalidate.sort(compareSlugs);
    review.sort(compareSlugs);
    const noisy = selected.filter((page) => page.noise).length;
    if (noisy) {
      uncertainty.push(
        `${noisy} selected Page(s) are stale only through comments or untouched members; revalidating them instead would avoid ${noisy} Agent call(s).`,
      );
    }
    if (review.length) {
      uncertainty.push(
        `${review.length} Page(s) use the change only through an import and cite no changed code: a Refresh would see no changed evidence, so review them, and Revalidate or regenerate each one that no longer holds.`,
      );
    }
    const broad = direct.length;
    const body = {
      version: IMPACT_POLICY_VERSION as typeof IMPACT_POLICY_VERSION,
      policy,
      revision: { before: input.revision.before, after: input.revision.after },
      changed: {
        files: changes.length,
        withSymbols: changes.length - unsupported.length,
        unsupported,
      },
      selected,
      excluded,
      revalidate,
      review,
      fallback,
      estimate: {
        agentCalls: selected.length,
        inputTokens: selected.length * policy.tokensPerPage,
        agentCallsAvoided: broad - selected.length,
        inputTokensAvoided: (broad - selected.length) * policy.tokensPerPage,
      },
      uncertainty,
    };
    const { version, ...rest } = body;
    return { version, planId: createHash("sha256").update(JSON.stringify(body)).digest("hex"), ...rest };
  };

  if (policy.mode === "file") return finish(fileSelection("direct-file"), [], null);
  const broaden = (fallback: ImpactFallback) => {
    revalidate.length = 0;
    review.length = 0;
    return finish(fileSelection("fallback-broad"), [], fallback);
  };

  if (changes.length > policy.maxChangedFiles) {
    uncertainty.push(`${changes.length} changed files exceed the ${policy.maxChangedFiles}-file analysis ceiling.`);
    return broaden("too-many-changes");
  }

  // Direct, per symbol.
  const selected = new Map<string, SelectedPage>();
  const excluded = new Map<string, ExcludedPage>();
  for (const page of direct) {
    const evidence = evidenceFor(page);
    const citesUnsupported = page.refs.some((ref) => unsupportedPaths.has(ref.path));
    if (page.direct === "stale" && staleOnlyThroughNoise(page, changes)) {
      if (policy.revalidateNoise) {
        revalidate.push({ slug: page.slug, id: page.id, reason: "noise-revalidate", confidence: 1, evidence });
      } else {
        selected.set(page.slug, { slug: page.slug, id: page.id, reason: "direct-stale", confidence: 1, evidence, noise: true });
      }
    } else if (page.direct === "stale" || page.direct === "broken") {
      selected.set(page.slug, {
        slug: page.slug,
        id: page.id,
        reason: page.direct === "stale" ? "direct-stale" : "direct-broken",
        confidence: 1,
        evidence,
      });
    } else if (citesUnsupported) {
      // No grammar: the drift check's verdict there is a whole-file
      // comparison at best, so the change is taken at its word.
      selected.set(page.slug, { slug: page.slug, id: page.id, reason: "fallback-unsupported", confidence: 1, evidence });
    } else if (page.direct === "fresh") {
      excluded.set(page.slug, { slug: page.slug, id: page.id, reason: "direct-fresh", confidence: 0, evidence });
    } else {
      selected.set(page.slug, { slug: page.slug, id: page.id, reason: "direct-unknown", confidence: 1, evidence });
    }
  }
  if (unsupported.length) {
    uncertainty.push(`No grammar for ${unsupported.join(", ")}: Pages citing them are refreshed without a per-symbol check.`);
  }
  if (policy.mode === "symbol") return finish([...selected.values()], [...excluded.values()], null);

  // Expanded: follow imports from every changed file with changed or removed symbols.
  if (input.importers === null) {
    uncertainty.push("The import graph is unavailable, so dependents of the change could not be found.");
    return broaden("graph-unavailable");
  }
  const importers = input.importers;
  type Reach = { confidence: number; evidence: ImpactEvidence[] };
  const reached = new Map<string, Reach>();
  // A Page keeps its strongest reach, and only the chains that achieve it:
  // a weaker chain explains nothing the decision rests on.
  const consider = (page: ImpactPage, confidence: number, evidence: ImpactEvidence) => {
    const prior = reached.get(page.slug);
    if (!prior || confidence > prior.confidence) reached.set(page.slug, { confidence, evidence: [evidence] });
    else if (confidence === prior.confidence) prior.evidence.push(evidence);
  };

  for (const change of changes) {
    const names = changedNames(change);
    if (!names.length) continue;
    let frontier: { path: string; names: string[]; confidence: number }[] = [
      { path: change.path, names, confidence: 1 },
    ];
    // A file is expanded at most once, which bounds a cycle. One that only
    // imported the changed file at the first hop may still use what the
    // change reached at the second, so being seen is not being expanded.
    const expandedFrom = new Set<string>([change.path]);
    for (let depth = 1; depth <= policy.depth && frontier.length; depth += 1) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        // A changed importer is followed like any other: a Page citing one of
        // its unchanged declarations is direct-fresh, and only this reach
        // can show that the declaration uses the change.
        for (const importer of importers.get(node.path) ?? []) {
          const used = importer.mentions.filter((name) => node.names.includes(name));
          // One hop further, a name is the importer's own: its uses are unknown.
          const hop = depth === 1 ? 1 : 0.5;
          for (const page of input.pages) {
            const refs = page.refs.filter((ref) => ref.path === importer.path);
            if (!refs.length) continue;
            const confidence =
              hop * Math.max(...refs.map((ref) => refConfidence(ref, importer, used, policy.propagation)));
            consider(page, confidence, {
              changedPath: change.path,
              symbols: used.length ? used : node.names,
              importer: importer.path,
              depth,
            });
          }
          if (used.length && !expandedFrom.has(importer.path)) {
            expandedFrom.add(importer.path);
            // Under closure the next hop looks for what the change reached
            // here, not for the original names, which a caller rarely uses.
            const carried =
              policy.propagation === "closure" ? [...new Set([...used, ...(importer.affected ?? [])])].sort() : used;
            next.push({ path: importer.path, names: carried, confidence: node.confidence * hop });
          }
        }
      }
      frontier = next;
    }
  }

  const expanded: SelectedPage[] = [];
  /** Dependency Pages a Refresh can act on: stale through noise, so they carry changed evidence. */
  const refreshable = new Set<string>();
  const revalidating = new Set(revalidate.map((page) => page.slug));
  for (const [slug, reach] of [...reached.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (selected.has(slug)) continue;
    if (revalidating.has(slug)) {
      if (reach.confidence < policy.minConfidence) continue;
      // A real dependency outranks noise: the Page is refreshed after all.
      revalidate.splice(revalidate.findIndex((page) => page.slug === slug), 1);
      refreshable.add(slug);
    }
    const page = input.pages.find((p) => p.slug === slug)!;
    if (reach.confidence >= policy.minConfidence) {
      excluded.delete(slug);
      expanded.push({ slug, id: page.id, reason: "dependency", confidence: reach.confidence, evidence: reach.evidence });
    } else if (!excluded.has(slug)) {
      excluded.set(slug, {
        slug,
        id: page.id,
        reason: reach.confidence <= IMPORTS_ONLY_UNCHANGED ? "imports-only-unchanged" : "below-confidence",
        confidence: reach.confidence,
        evidence: reach.evidence,
      });
    }
  }
  // The ceiling bounds Agent work. Dependents listed for review cost none,
  // and broadening would only hide them, so it binds only when they would be
  // refreshed.
  if (expanded.length > policy.maxExpandedPages) {
    if (policy.dependencies === "refresh") {
      uncertainty.push(
        `${expanded.length} dependent Pages exceed the ${policy.maxExpandedPages}-Page expansion ceiling; refreshing every Page citing a changed file instead.`,
      );
      return broaden("over-expansion-ceiling");
    }
    uncertainty.push(
      `${expanded.length} dependent Pages exceed the ${policy.maxExpandedPages}-Page expansion ceiling: the change reaches widely, so the review list is long.`,
    );
  }
  for (const page of expanded) {
    if (policy.dependencies === "review" && !refreshable.has(page.slug)) review.push(page);
    else selected.set(page.slug, page);
  }
  return finish([...selected.values()], [...excluded.values()], null);
}

/** The identity of one selected Page's evidence chain, so a trace can name the change that caused a refresh. */
export function impactEvidenceId(evidence: readonly ImpactEvidence[]): string {
  return createHash("sha256").update(JSON.stringify(evidence)).digest("hex").slice(0, 16);
}

/**
 * The plan reduced for the record a person reads (`codewiki sweep --json`):
 * slugs, reasons, confidences and counts, no paths beyond the changed files'.
 * Each selected Page keeps its evidence chain's identity; the chain itself
 * stays in the plan, under `planId`.
 */
export function impactPlanSummary(plan: ImpactPlan) {
  return {
    version: plan.version,
    planId: plan.planId,
    mode: plan.policy.mode,
    revision: plan.revision,
    changed: plan.changed,
    selected: plan.selected.map((page) => ({
      slug: page.slug,
      reason: page.reason,
      confidence: page.confidence,
      evidenceId: impactEvidenceId(page.evidence),
    })),
    excluded: plan.excluded.map((page) => ({ slug: page.slug, reason: page.reason, confidence: page.confidence })),
    revalidate: plan.revalidate.map((page) => page.slug),
    review: plan.review.map((page) => ({
      slug: page.slug,
      confidence: page.confidence,
      evidenceId: impactEvidenceId(page.evidence),
    })),
    fallback: plan.fallback,
    estimate: plan.estimate,
  };
}

/**
 * The plan reduced for a benchmark trace (COD-209). It holds Page ids,
 * never slugs, because a slug is made from a title, and the unsupported
 * changes as a count, not as paths. Each selected or reviewed Page keeps
 * the identity of the evidence chain that put it there, so a trace connects
 * every refresh to the change that caused it.
 */
export function impactTraceSummary(plan: ImpactPlan) {
  const page = (p: SelectedPage) => ({
    pageId: p.id,
    reason: p.reason,
    confidence: p.confidence,
    evidenceId: impactEvidenceId(p.evidence),
  });
  const excluded: Partial<Record<ExcludedPage["reason"], number>> = {};
  for (const p of plan.excluded) excluded[p.reason] = (excluded[p.reason] ?? 0) + 1;
  return {
    version: plan.version,
    planId: plan.planId,
    policy: plan.policy,
    changed: {
      files: plan.changed.files,
      withSymbols: plan.changed.withSymbols,
      unsupported: plan.changed.unsupported.length,
    },
    selected: plan.selected.map(page),
    review: plan.review.map(page),
    revalidate: plan.revalidate.length,
    excluded,
    fallback: plan.fallback,
    estimate: plan.estimate,
    uncertain: plan.uncertainty.length,
  };
}

export type ImpactTraceSummary = ReturnType<typeof impactTraceSummary>;
