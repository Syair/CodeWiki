/**
 * Outline-pass operations — the one seam every `/api/outline/*` route dispatches
 * through (COD-48, ADR-0011).
 *
 * Each route used to carry its own guard + state-mutation + spawn orchestration
 * against the `outline-state` singleton; the logic was untestable without the
 * Next.js route machinery. These ops hold that logic instead, so routes shrink
 * to parse → validate → resolve target → call op → map result, and the logic
 * gets a plain vitest surface (drive it with a temp-dir `cwd` and injected
 * `deps`).
 *
 * Contract:
 *   - Every op returns an {@link OpResult}: a fresh snapshot on success, or an
 *     {@link OpError} with a semantic `code` the route maps to an HTTP status
 *     (`bad-request`→400, `not-found`→404, `conflict`→409, `internal`→500).
 *     HTTP status codes never appear here — that mapping lives at the route.
 *   - The background runners (survey/outline pipeline, the batch, single-page
 *     retry) are injected via {@link OutlineOpDeps}, defaulting to the real
 *     impls. Tests pass synchronous fakes so the fire-and-forget spawn can't
 *     race test teardown. The store itself is imported directly and isolated by
 *     `projectPath` (the temp `cwd`), exactly as `outline-run.test.ts` does.
 */

import {
  resolveAgent as resolveAgentImpl,
  type ResolveAgentResult,
} from "@/lib/agents";
import type { PageType } from "./schema";
import { roleOf } from "./schema";
import { isTerminal } from "./outline-phase";
import {
  getAbortController,
  getState,
  newAbortController,
  patchBatchPage,
  patchState,
  recordPlanningApprovedPages,
  recordPlanningCoverageRecompute,
  resetState,
  setError,
  transitionPhase,
  addDraftPage,
  patchDraftPage,
  removeDraftPage,
  type BatchPageState,
  type CoverageScope,
  type PlanBatchInfo,
  type OutlineStateSnapshot,
} from "./outline-state";
import { listPagesWithFrontmatter } from "./wiki-pages";
import { runOutlinePipeline, type RunPipelineOptions } from "./outline-run";
import { runBatch, retryOnePage, type StartBatchOptions } from "./outline-batch";
import {
  buildCoverageReport,
  buildCoverageGraph,
  type CoverageReport,
  type CoverageGraph,
} from "./coverage";
import {
  buildPlanningSlices,
  selectPlanningSlices,
  progressByArea,
} from "./planning-slices";
import { DEFAULT_PAGE_BUDGET } from "./merge-run";
import { buildPlanningBrief } from "./planning-brief";
import { buildRoutingMap } from "./routing-map";
import {
  computeCoveragePlanResult,
  type CoveragePlanResult,
} from "./coverage-result";
import { readPage } from "./read";
import { splitPage } from "@/lib/drift/frontmatter";
import { areaFilesFromReferences } from "./area-files";
import type { AreaPlanScope } from "./outline-state";
import type { WikiTarget } from "./target";
import { persistPlanningThroughput } from "./planning-throughput-service";
import {
  refreshProposalBacklog,
  updateProposalBacklogStatus,
} from "./proposal-backlog";
import { cancelScoutAhead, startScoutAhead } from "./scout-ahead";

/** What `startAreaPlan` needs from an Area overview to scope the plan (COD-71). */
export type AreaOverviewInfo = {
  /** The overview's forest id (the parent for detail pages). */
  id: string | null;
  title: string;
  /** Files the overview claims — recovered from its own citations (COD-46). */
  files: string[];
};

/** Read an Area overview and recover its claimed files from its citations. */
async function defaultLoadAreaOverview(
  wikiDir: string,
  slug: string,
): Promise<AreaOverviewInfo | null> {
  const raw = await readPage(slug, wikiDir);
  if (!raw) return null;
  const page = splitPage(raw.source);
  if (!page || roleOf(page.frontmatter) !== "area") return null;
  return {
    id: page.frontmatter.id ?? null,
    title: page.frontmatter.title,
    files: areaFilesFromReferences(page.frontmatter.references),
  };
}

/** Default number of top Gap-list files a Coverage-scoped plan targets (COD-69). */
export const DEFAULT_COVERAGE_PLAN_LIMIT = 40;
/** Hard ceiling on any client-supplied budget, so one request can't scope the whole repo. */
export const MAX_COVERAGE_PLAN_LIMIT = 200;
/** Default scout-call budget for a coverage batch (COD-94) — how many slices scout. */
export const DEFAULT_SCOUT_BUDGET = 8;
/**
 * Degree-ranked cap on an Area plan's target files (COD-94). Bounds the detail
 * prompt for an oversized Area, but — unlike the old lexicographic first-40 cut
 * that lived in `buildAreaDetailPrompt` — the cut is by import-graph degree
 * (`report.gaps` order) and the *capped* set is stored into `PlanningScope`, so
 * the prompt scope and the measured scope are identical (AC#1).
 */
export const MAX_AREA_PLAN_TARGETS = 40;

/* ------------------------------------------------------------------------ */
/* Result + error contract                                                   */
/* ------------------------------------------------------------------------ */

export type OpErrorCode = "bad-request" | "not-found" | "conflict" | "internal";
export type OpError = { code: OpErrorCode; message: string };
export type OpResult =
  | { ok: true; snapshot: OutlineStateSnapshot }
  | { ok: false; error: OpError };

/**
 * The one public projection of the store's state. `preparedRun` is server-only
 * — a whole routing map plus the Planning Brief text — and
 * {@link OutlineStateSnapshot} declares it omitted, but TypeScript cannot
 * enforce that on an `OutlineState` *value* (a wider object is assignable to an
 * `Omit` type). So the redaction happens here, at the single seam every op's
 * success path returns through, rather than at each call site.
 */
function publicSnapshot(cwd: string): OutlineStateSnapshot {
  const { preparedRun: _preparedRun, ...snapshot } = getState(cwd);
  void _preparedRun;
  return snapshot;
}

const ok = (cwd: string): OpResult => ({ ok: true, snapshot: publicSnapshot(cwd) });
const fail = (code: OpErrorCode, message: string): OpResult => ({
  ok: false,
  error: { code, message },
});

/** Map the agent-resolver's neutral reason onto our error vocabulary. */
function agentError(r: Extract<ResolveAgentResult, { ok: false }>): OpResult {
  return fail(r.reason === "unknown" ? "not-found" : "conflict", r.message);
}

/* ------------------------------------------------------------------------ */
/* Injected seam — background runners + agent resolution                     */
/* ------------------------------------------------------------------------ */

export type OutlineOpDeps = {
  resolveAgent: (agentId: string, model?: string) => ResolveAgentResult;
  runPipeline: (opts: RunPipelineOptions) => Promise<void>;
  runBatch: (opts: StartBatchOptions) => Promise<void>;
  retryOnePage: (opts: Parameters<typeof retryOnePage>[0]) => Promise<void>;
  /** Live Coverage computation (COD-69) — injected so ops test with a stub report. */
  buildCoverage: (target: WikiTarget) => Promise<CoverageReport>;
  /** Live Coverage + graph inputs (COD-94) — for planning-slice construction. */
  buildCoverageGraph: (target: WikiTarget) => Promise<CoverageGraph>;
  /** Load an Area overview's id/title/files (COD-71) — injected for testing. */
  loadAreaOverview: (wikiDir: string, slug: string) => Promise<AreaOverviewInfo | null>;
  runScoutAhead?: typeof startScoutAhead;
};

const defaultDeps: OutlineOpDeps = {
  resolveAgent: resolveAgentImpl,
  runPipeline: runOutlinePipeline,
  runBatch,
  retryOnePage,
  buildCoverage: buildCoverageReport,
  buildCoverageGraph,
  loadAreaOverview: defaultLoadAreaOverview,
  runScoutAhead: startScoutAhead,
};

/* ------------------------------------------------------------------------ */
/* Edit action — the one structured op input. The Zod schema that validates  */
/* the wire body stays in the /edit route; this is its narrowed domain type. */
/* ------------------------------------------------------------------------ */

export type EditAction =
  | { op: "rename"; id: string; title: string }
  | { op: "delete"; id: string }
  | { op: "update"; id: string; purpose?: string; topic?: string; type?: PageType }
  | { op: "add"; title: string; type: PageType; topic: string; purpose: string };

/* ------------------------------------------------------------------------ */
/* Operations                                                                */
/* ------------------------------------------------------------------------ */

/**
 * Start the survey + outline pipeline for a project. 409 if a run is already in
 * flight (non-terminal phase). Lists existing pages synchronously (a failure
 * parks the run in `error` and surfaces as 500) before firing the pipeline.
 */
export async function startOutline(
  input: { cwd: string; wikiDir: string; agentId: string; model?: string },
  deps: OutlineOpDeps = defaultDeps,
): Promise<OpResult> {
  const { cwd, wikiDir, agentId } = input;
  const resolved = deps.resolveAgent(agentId, input.model);
  if (!resolved.ok) return agentError(resolved);

  const current = getState(cwd);
  if (!isTerminal(current.phase)) {
    return fail(
      "conflict",
      `An outline run is already in flight (phase: ${current.phase}). Cancel it first.`,
    );
  }

  resetState(cwd);
  patchState(cwd, {
    runAgent: { id: resolved.agent.id, model: resolved.agent.model },
  });
  newAbortController(cwd);
  // Pre-transition so /state polls immediately see "surveying".
  transitionPhase(cwd, "surveying");

  // Phase is already "surveying" — a throw here with no pipeline running would
  // otherwise hang the UI on that phase forever, so park it in error.
  let existingPages;
  try {
    existingPages = await listPagesWithFrontmatter(wikiDir);
  } catch (err) {
    const message = `Failed to list existing pages: ${
      err instanceof Error ? err.message : String(err)
    }`;
    setError(cwd, message);
    return fail("internal", message);
  }
  getState(cwd).existingPages = existingPages;

  // Fire-and-forget; the pipeline catches its own errors → state.errorMessage.
  // This catch is the backstop for anything thrown outside its try (otherwise
  // the UI polls "surveying" forever against a pipeline that died silently).
  void deps
    .runPipeline({
      projectPath: cwd,
      agent: resolved.agent,
      cwd,
      wikiDir,
      existingPages,
      preparedRun: { kind: "bootstrap" },
    })
    .catch((err) => {
      console.error("[outline-ops] start pipeline crashed:", err);
      setError(cwd, err instanceof Error ? err.message : String(err));
    });

  return ok(cwd);
}

/**
 * Start a Coverage planning batch (COD-94, ADR-0031). Replaces COD-69's flat
 * top-N-file prompt: the server builds deterministic **Planning slices** from the
 * whole live Gap list, selects a budget-bounded, Area-diverse subset (a hub-heavy
 * Area cannot consume the batch), and drives bounded parallel scouts + one merge
 * pass into the same review gate. `coverageScope.targetFiles` is the distinct
 * seed-gap set of the selected slices — the exact set COD-73 measures actual
 * closure over. Two budgets: `scoutBudget` (how many slices scout) and
 * `pageBudget` (how many proposals reach review). 409 if a run is already in
 * flight; 400 if there is nothing to plan.
 */
export async function startCoveragePlan(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    scoutBudget?: number;
    pageBudget?: number;
  },
  deps: OutlineOpDeps = defaultDeps,
): Promise<OpResult> {
  const { cwd, wikiDir, agentId } = input;

  // Validate the client-supplied budgets before any state mutation.
  let scoutBudget = DEFAULT_SCOUT_BUDGET;
  if (input.scoutBudget !== undefined) {
    if (!Number.isInteger(input.scoutBudget) || input.scoutBudget < 1) {
      return fail("bad-request", "scoutBudget must be a positive integer");
    }
    scoutBudget = Math.min(input.scoutBudget, MAX_COVERAGE_PLAN_LIMIT);
  }
  let pageBudget = DEFAULT_PAGE_BUDGET;
  if (input.pageBudget !== undefined) {
    if (!Number.isInteger(input.pageBudget) || input.pageBudget < 1) {
      return fail("bad-request", "pageBudget must be a positive integer");
    }
    pageBudget = Math.min(input.pageBudget, MAX_COVERAGE_PLAN_LIMIT);
  }

  const resolved = deps.resolveAgent(agentId, input.model);
  if (!resolved.ok) return agentError(resolved);

  const current = getState(cwd);
  if (!isTerminal(current.phase)) {
    return fail(
      "conflict",
      `An outline run is already in flight (phase: ${current.phase}). Cancel it first.`,
    );
  }

  resetState(cwd);
  patchState(cwd, {
    runAgent: { id: resolved.agent.id, model: resolved.agent.model },
  });
  newAbortController(cwd);
  // Pre-transition so /state polls immediately see the run has started; the
  // pipeline skips the survey and moves to "outlining" (scouting) on its first tick.
  transitionPhase(cwd, "surveying");

  // Server-authoritative: derive the gap universe + graph inputs from live Coverage.
  let graph: CoverageGraph;
  try {
    graph = await deps.buildCoverageGraph({ cwd, wikiDir });
  } catch (err) {
    const message = `Failed to compute Coverage: ${
      err instanceof Error ? err.message : String(err)
    }`;
    setError(cwd, message);
    return fail("internal", message);
  }
  const { report, edges, map } = graph;

  if (report.gaps.length === 0) {
    // Nothing to plan — unwind to idle so the UI isn't stranded on "surveying".
    resetState(cwd);
    return fail(
      "bad-request",
      "Coverage has no gaps to plan — every file is already documented.",
    );
  }

  // Deterministic slice construction, then budget-bounded Area-diverse selection.
  const allSlices = buildPlanningSlices({
    gaps: report.gaps,
    edges,
    areas: report.areas,
    map,
  });
  const selected = selectPlanningSlices(allSlices, {
    scoutBudget,
    progress: progressByArea(report.areas),
  });
  if (selected.length === 0) {
    resetState(cwd);
    return fail(
      "bad-request",
      "No planning slices could be built from the current gaps.",
    );
  }

  // The batch's target gaps = the distinct seed gaps of the selected slices, in
  // Gap-list (degree) order — the exact set COD-73 measures actual closure over.
  const targetSet = new Set<string>();
  for (const s of selected) for (const g of s.seedGaps) targetSet.add(g);
  const targetGaps = report.gaps.filter((g) => targetSet.has(g.path));

  const coverageScope: CoverageScope = {
    targetFiles: targetGaps.map((g) => g.path),
    targetTiers: Object.fromEntries(targetGaps.map((g) => [g.path, g.tier])),
    baseline: report.totals,
    limit: targetGaps.length,
    capturedAt: new Date().toISOString(),
  };

  // Batch-level breadth for the review summary (WI8): what this batch considered
  // and analyzed, plus each target's Area so review can count cross-Area Flows.
  const targetAreas: Record<string, string> = {};
  for (const g of targetGaps) if (g.area) targetAreas[g.path] = g.area.id;
  const planBatchInfo: PlanBatchInfo = {
    slicesAnalyzed: selected.length,
    areasAnalyzed: new Set(selected.flatMap((s) => s.areaIds)).size,
    gapsConsidered: report.gaps.length,
    targetAreas,
  };
  patchState(cwd, { coverageScope, planBatchInfo });

  let existingPages;
  try {
    existingPages = await listPagesWithFrontmatter(wikiDir);
  } catch (err) {
    const message = `Failed to list existing pages: ${
      err instanceof Error ? err.message : String(err)
    }`;
    setError(cwd, message);
    return fail("internal", message);
  }
  getState(cwd).existingPages = existingPages;

  void deps
    .runPipeline({
      projectPath: cwd,
      agent: resolved.agent,
      cwd,
      wikiDir,
      existingPages,
      preparedRun: {
        kind: "batch",
        slices: selected,
        pageBudget,
        brief: buildPlanningBrief({ map }),
        map,
      },
    })
    .catch((err) => {
      console.error("[outline-ops] coverage-plan pipeline crashed:", err);
      setError(cwd, err instanceof Error ? err.message : String(err));
    });

  return ok(cwd);
}

/**
 * Start an Area-scoped planning run (COD-71, ADR-0022). Resolves the Area by its
 * overview slug, derives the Area's current non-Documented files from live
 * Coverage, snapshots them as the scope, and drives the existing Area-detail
 * proposal (deepenArea) into the shared review workflow — so the old immediate
 * generate-all no longer bypasses review. Approved pages generate as children of
 * the Area (its immutable overview id) with `outline` provenance. 404 if the
 * slug isn't an Area overview; 400 if the Area is fully documented.
 */
export async function startAreaPlan(
  input: { cwd: string; wikiDir: string; agentId: string; model?: string; slug: string },
  deps: OutlineOpDeps = defaultDeps,
): Promise<OpResult> {
  const { cwd, wikiDir, agentId, slug } = input;
  const resolved = deps.resolveAgent(agentId, input.model);
  if (!resolved.ok) return agentError(resolved);

  const current = getState(cwd);
  if (!isTerminal(current.phase)) {
    return fail(
      "conflict",
      `An outline run is already in flight (phase: ${current.phase}). Cancel it first.`,
    );
  }

  // Resolve the Area by stable identity before mutating any state.
  let overview: AreaOverviewInfo | null;
  try {
    overview = await deps.loadAreaOverview(wikiDir, slug);
  } catch (err) {
    return fail(
      "internal",
      `Failed to read Area overview: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!overview) {
    return fail("not-found", `No Area overview found for "${slug}".`);
  }

  resetState(cwd);
  patchState(cwd, {
    runAgent: { id: resolved.agent.id, model: resolved.agent.model },
  });
  newAbortController(cwd);
  transitionPhase(cwd, "surveying");

  let report: CoverageReport;
  try {
    report = await deps.buildCoverage({ cwd, wikiDir });
  } catch (err) {
    const message = `Failed to compute Coverage: ${
      err instanceof Error ? err.message : String(err)
    }`;
    setError(cwd, message);
    return fail("internal", message);
  }

  // The Area's target gaps = its claimed files that are still non-Documented,
  // taken in the Gap list's degree-ranked order, then degree-capped (COD-94). The
  // *same* capped list is both stored into the scope and threaded to the prompt,
  // so a documented or lexicographically-earlier non-target file can never leak
  // into planning (the divergence AC#1 forbids).
  const areaFileSet = new Set(overview.files);
  const targetGaps = report.gaps
    .filter((g) => areaFileSet.has(g.path))
    .slice(0, MAX_AREA_PLAN_TARGETS);
  if (targetGaps.length === 0) {
    resetState(cwd);
    return fail(
      "bad-request",
      `"${overview.title}" is fully documented — no gaps to plan.`,
    );
  }

  const coverageScope: CoverageScope = {
    targetFiles: targetGaps.map((g) => g.path),
    targetTiers: Object.fromEntries(targetGaps.map((g) => [g.path, g.tier])),
    baseline: report.totals,
    limit: targetGaps.length,
    capturedAt: new Date().toISOString(),
  };
  const areaPlan: AreaPlanScope = {
    parentId: overview.id,
    overviewSlug: slug,
    areaTitle: overview.title,
  };
  patchState(cwd, { coverageScope, areaPlan });

  let existingPages;
  try {
    existingPages = await listPagesWithFrontmatter(wikiDir);
  } catch (err) {
    const message = `Failed to list existing pages: ${
      err instanceof Error ? err.message : String(err)
    }`;
    setError(cwd, message);
    return fail("internal", message);
  }
  getState(cwd).existingPages = existingPages;

  void deps
    .runPipeline({
      projectPath: cwd,
      agent: resolved.agent,
      cwd,
      wikiDir,
      existingPages,
      preparedRun: {
        kind: "area",
        slices: [],
        pageBudget: DEFAULT_PAGE_BUDGET,
        brief: buildPlanningBrief({ map: buildRoutingMap([]) }),
        map: buildRoutingMap([]),
      },
    })
    .catch((err) => {
      console.error("[outline-ops] area-plan pipeline crashed:", err);
      setError(cwd, err instanceof Error ? err.message : String(err));
    });

  return ok(cwd);
}

/**
 * Re-run only the Outline agent against the existing survey markdown — a cheap
 * re-roll without another Survey pass. Valid from `review` or `error`.
 */
export function reproposeOutline(
  input: { cwd: string; wikiDir: string; agentId: string; model?: string },
  deps: OutlineOpDeps = defaultDeps,
): OpResult {
  const { cwd, wikiDir, agentId } = input;
  const resolved = deps.resolveAgent(agentId, input.model);
  if (!resolved.ok) return agentError(resolved);

  const state = getState(cwd);
  if (state.phase !== "review" && state.phase !== "error") {
    return fail(
      "conflict",
      `Cannot re-propose in phase "${state.phase}". Re-propose is only valid from review or error.`,
    );
  }
  if (!state.surveyMarkdown) {
    return fail(
      "conflict",
      "No survey markdown available — run /api/outline/start first.",
    );
  }

  newAbortController(cwd);
  // Wipe the prior draft + outline output but keep survey + existingPages.
  patchState(cwd, {
    draftPages: [],
    outlineStdout: "",
    outlineAttempt: 0,
    outlineErrors: [],
    errorMessage: undefined,
    runAgent: { id: resolved.agent.id, model: resolved.agent.model },
  });
  transitionPhase(cwd, "outlining");

  void deps
    .runPipeline({
      projectPath: cwd,
      agent: resolved.agent,
      cwd,
      wikiDir,
      existingPages: state.existingPages,
      preparedRun: state.preparedRun ?? { kind: "bootstrap" },
      reuseSurvey: true,
    })
    .catch(() => {});

  return ok(cwd);
}

/**
 * Accept the chosen subset of draft pages, seed the batch queue, move to
 * `batching`, and kick off the bounded-concurrency runner. Valid from `review`.
 */
export function approveOutline(
  input: { cwd: string; wikiDir: string; agentId: string; model?: string; pageIds: string[] },
  deps: OutlineOpDeps = defaultDeps,
): OpResult {
  const { cwd, wikiDir, agentId, pageIds } = input;
  const resolved = deps.resolveAgent(agentId, input.model);
  if (!resolved.ok) return agentError(resolved);

  const state = getState(cwd);
  if (state.phase !== "review") {
    return fail("conflict", `Cannot approve in phase "${state.phase}".`);
  }

  const wanted = new Set(pageIds);
  // COD-71: for an Area plan, seed each page with the Area overview's id as its
  // forest parent so it generates as a child of the Area.
  const parent = state.scope?.kind === "area" ? state.scope.parentId ?? undefined : undefined;
  const seeded: BatchPageState[] = state.draftPages
    .filter((p) => wanted.has(p.id))
    .map((p) => {
      const planningBrief =
        state.preparedRun?.kind === "batch" || state.preparedRun?.kind === "area"
          ? state.preparedRun.slices.find((slice) =>
              p.evidence?.sourceSliceIds.includes(slice.id),
            )?.planningBrief ?? state.preparedRun.brief.text
          : state.preparedRun?.kind === "discovery"
            ? state.preparedRun.brief.text
            : undefined;
      return {
        id: p.id,
        title: p.title,
        type: p.type,
        topic: p.topic,
        purpose: p.purpose,
        candidate_references: p.candidate_references,
        evidence: p.evidence,
        planningBrief,
        status: "queued",
        stdout: "",
        attempts: 0,
        ...(parent ? { parent } : {}),
      };
    });
  if (seeded.length === 0) {
    return fail("bad-request", "No matching draft pages to approve");
  }

  patchState(cwd, {
    batch: seeded,
    runAgent: { id: resolved.agent.id, model: resolved.agent.model },
  });
  recordPlanningApprovedPages(cwd, seeded.length);
  newAbortController(cwd);
  transitionPhase(cwd, "batching");

  const generation = deps.runBatch({ projectPath: cwd, agent: resolved.agent, cwd, wikiDir });
  void generation.catch((err) => {
      console.error("[outline-ops] batch runner crashed:", err);
      setError(cwd, err instanceof Error ? err.message : String(err));
    });
  const prepared = state.preparedRun;
  if (
    deps.runScoutAhead &&
    (prepared?.kind === "batch" || prepared?.kind === "area") &&
    prepared.aheadSlices &&
    prepared.aheadSlices.length > 0
  ) {
    void deps.runScoutAhead({
      projectPath: cwd,
      agent: resolved.agent,
      cwd,
      wikiDir,
      slices: prepared.aheadSlices,
      pageBudget: prepared.pageBudget,
      generation,
    }).catch((error) => {
      console.error("[outline-ops] scout-ahead failed (non-fatal):", error);
    });
  }

  return ok(cwd);
}

/**
 * Re-run one failed batch page in place. Valid from `summary` (the usual case
 * after a partial failure) or `batching`.
 */
export function retryOutlinePage(
  input: { cwd: string; wikiDir: string; agentId: string; model?: string; pageId: string },
  deps: OutlineOpDeps = defaultDeps,
): OpResult {
  const { cwd, wikiDir, agentId, pageId } = input;
  const resolved = deps.resolveAgent(agentId, input.model);
  if (!resolved.ok) return agentError(resolved);

  const state = getState(cwd);
  if (state.phase !== "summary" && state.phase !== "batching") {
    return fail("conflict", `Cannot retry in phase "${state.phase}".`);
  }
  const page = state.batch.find((p) => p.id === pageId);
  if (!page) return fail("not-found", "Batch page not found");
  if (page.status !== "failed") {
    return fail(
      "conflict",
      `Page is not in "failed" status (currently: ${page.status})`,
    );
  }

  // Ensure the project has a *live* AbortController for the retry run — but
  // never mint one over a controller something else is still running under.
  // `newAbortController` aborts the one it replaces, and during `batching` that
  // is the exact controller `runBatch` captured and threads into every in-flight
  // `generatePage`: minting here would SIGTERM every running page and drop the
  // whole queue, which is the opposite of "retry just this one". The same holds
  // for a second retry launched while the first is still generating.
  const live = getAbortController(cwd);
  if (!live || live.signal.aborted) newAbortController(cwd);
  // A retry may run under a different picked model than the original batch.
  patchState(cwd, {
    runAgent: { id: resolved.agent.id, model: resolved.agent.model },
  });

  void deps
    .retryOnePage({
      projectPath: cwd,
      pageId,
      agent: resolved.agent,
      cwd,
      wikiDir,
    })
    .catch((err) => {
      console.error(`[outline-ops] retry of "${pageId}" crashed:`, err);
      patchBatchPage(cwd, pageId, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        finishedAt: new Date().toISOString(),
      });
    });

  return ok(cwd);
}

/**
 * Hard cancel for the in-flight run. Behaviour depends on phase (ADR-0011):
 * surveying/outlining abort → error; review discards the draft → idle; batching
 * aborts in-flight + drops queued → summary. From summary/error it clears
 * the finished run → idle so the Plan page can start again. Idle is a no-op.
 * Never fails.
 */
export function cancelOutline(input: { cwd: string }): OpResult {
  const { cwd } = input;
  cancelScoutAhead(cwd);
  const state = getState(cwd);

  switch (state.phase) {
    case "surveying":
    case "outlining": {
      getAbortController(cwd)?.abort();
      setError(cwd, "Cancelled");
      return ok(cwd);
    }
    case "review": {
      // No background work; just discard the draft.
      resetState(cwd);
      return ok(cwd);
    }
    case "batching": {
      getAbortController(cwd)?.abort();
      for (const p of getState(cwd).batch) {
        if (p.status === "queued" || p.status === "running") {
          patchBatchPage(cwd, p.id, {
            status: "failed",
            error: "Cancelled by user",
            finishedAt: new Date().toISOString(),
          });
        }
      }
      // runBatch will see the abort and self-transition to summary, but if it
      // hasn't yet, force the move so the UI updates immediately.
      transitionPhase(cwd, "summary");
      return ok(cwd);
    }
    case "summary":
    case "error": {
      resetState(cwd);
      return ok(cwd);
    }
    default:
      return ok(cwd);
  }
}

/**
 * Mutate the draft outline (rename / delete / update / add). Valid from
 * `review` only. The wire body is Zod-validated at the route; `action` is the
 * narrowed result.
 */
export function editOutline(input: { cwd: string; action: EditAction }): OpResult {
  const { cwd, action } = input;
  const state = getState(cwd);
  if (state.phase !== "review") {
    return fail("conflict", `Cannot edit outline in phase "${state.phase}"`);
  }

  switch (action.op) {
    case "rename": {
      if (!patchDraftPage(cwd, action.id, { title: action.title })) {
        return fail("not-found", "Page not found");
      }
      break;
    }
    case "delete": {
      if (!removeDraftPage(cwd, action.id)) {
        return fail("not-found", "Page not found");
      }
      break;
    }
    case "update": {
      const patch: { purpose?: string; topic?: string; type?: PageType } = {};
      if (action.purpose !== undefined) patch.purpose = action.purpose;
      if (action.topic !== undefined) patch.topic = action.topic;
      if (action.type !== undefined) patch.type = action.type;
      if (!patchDraftPage(cwd, action.id, patch)) {
        return fail("not-found", "Page not found");
      }
      break;
    }
    case "add": {
      addDraftPage(cwd, {
        origin: "user",
        title: action.title,
        type: action.type,
        purpose: action.purpose,
        topic: action.topic,
        candidate_references: [],
      });
      break;
    }
  }

  return ok(cwd);
}

/** The full snapshot for a project. Cheap; the PlanShell polls it every ~1s. */
export function outlineSnapshot(input: { cwd: string }): OutlineStateSnapshot {
  return publicSnapshot(input.cwd);
}

export async function approveOutlineWithBacklog(
  input: { cwd: string; wikiDir: string; agentId: string; model?: string; pageIds: string[] },
  deps: OutlineOpDeps = defaultDeps,
): Promise<OpResult> {
  const state = getState(input.cwd);
  if (
    state.phase === "review" &&
    (state.preparedRun?.kind === "batch" || state.preparedRun?.kind === "area")
  ) {
    try {
      const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
      const refreshed = await refreshProposalBacklog({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        map: graph.map,
        liveGapFiles: graph.report.gaps.map((gap) => gap.path),
        slices: state.preparedRun.slices,
        decisions: state.planningDecisions,
        ...(state.scope?.kind === "area" && state.scope.parentId
          ? { forcedParentByArea: { [state.scope.parentId]: state.scope.parentId } }
          : {}),
      });
      const byId = new Map(refreshed.map((entry) => [entry.id, entry]));
      const invalid = input.pageIds.filter((id) => {
        const entry = byId.get(id);
        return entry && entry.status !== "ready" && entry.status !== "approved";
      });
      if (invalid.length > 0) {
        return fail(
          "conflict",
          `${invalid.length} proposal${invalid.length === 1 ? " is" : "s are"} no longer fresh. Replan before generation.`,
        );
      }
    } catch (error) {
      console.error("[outline-ops] failed to recheck proposal backlog:", error);
      return fail("internal", "Could not refresh Planning evidence before generation.");
    }
  }
  const result = approveOutline(input, deps);
  if (result.ok) {
    try {
      await updateProposalBacklogStatus(input.wikiDir, input.pageIds, "approved");
    } catch (error) {
      console.error("[outline-ops] failed to mark proposal backlog approved:", error);
    }
  }
  return result;
}

/** Production cancel adapter that records a terminal cancellation before a
 * review reset can discard the ephemeral run state. */
export async function cancelOutlineWithThroughput(input: {
  cwd: string;
  wikiDir: string;
}): Promise<OpResult> {
  const phase = getState(input.cwd).phase;
  if (phase === "review") {
    try {
      await persistPlanningThroughput({
        projectPath: input.cwd,
        wikiDir: input.wikiDir,
        status: "cancelled",
      });
    } catch (error) {
      console.error("[outline-ops] failed to persist cancelled run throughput:", error);
    }
  }
  const result = cancelOutline({ cwd: input.cwd });
  if (phase === "surveying" || phase === "outlining" || phase === "batching") {
    try {
      await persistPlanningThroughput({
        projectPath: input.cwd,
        wikiDir: input.wikiDir,
        status: "cancelled",
      });
    } catch (error) {
      console.error("[outline-ops] failed to persist cancelled run throughput:", error);
    }
  }
  return result;
}

export type CoverageResultOp =
  | { ok: true; result: CoveragePlanResult }
  | { ok: false; error: OpError };

/**
 * The actual Coverage delta for a scoped run (COD-73). Recomputes live Coverage
 * and diffs it against the run's snapshotted `coverageScope` baseline. Meant to
 * be called once the batch is terminal (the Summary view), and again after a
 * retry — it is a fresh read each time, never cached, so it always reflects the
 * pages currently on disk. 400 if the run wasn't launched from Coverage.
 */
export async function coveragePlanResult(
  input: { cwd: string; wikiDir: string },
  deps: OutlineOpDeps = defaultDeps,
): Promise<CoverageResultOp> {
  const coverageStartedAt = Date.now();
  const state = getState(input.cwd);
  const coverage =
    state.scope?.kind === "batch" || state.scope?.kind === "area"
      ? state.scope.coverage
      : state.coverageScope;
  if (!coverage) {
    return {
      ok: false,
      error: {
        code: "bad-request",
        message: "This run was not launched from Coverage — no target scope to measure.",
      },
    };
  }

  let report: CoverageReport;
  try {
    report = await deps.buildCoverage({ cwd: input.cwd, wikiDir: input.wikiDir });
  } catch (err) {
    recordPlanningCoverageRecompute(input.cwd, Date.now() - coverageStartedAt);
    try {
      await persistPlanningThroughput({ projectPath: input.cwd, wikiDir: input.wikiDir });
    } catch (error) {
      console.error("[outline-ops] failed to persist Coverage throughput:", error);
    }
    return {
      ok: false,
      error: {
        code: "internal",
        message: `Failed to compute Coverage: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
    };
  }

  recordPlanningCoverageRecompute(input.cwd, Date.now() - coverageStartedAt);
  try {
    await persistPlanningThroughput({ projectPath: input.cwd, wikiDir: input.wikiDir });
  } catch (error) {
    console.error("[outline-ops] failed to persist Coverage throughput:", error);
  }
  return { ok: true, result: computeCoveragePlanResult(coverage, report) };
}
