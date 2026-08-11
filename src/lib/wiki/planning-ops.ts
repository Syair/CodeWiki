/**
 * Lifecycle-aware Planning Module.
 *
 * This is the one deep Interface between HTTP/UI adapters and Planning's
 * implementation, and — since ADR-0034's consolidation — the only one: every
 * `/api/outline/*` route except `/decision` dispatches through an op declared
 * here. Callers state an intent; the Module resolves wiki lifecycle, live
 * Coverage, deterministic slices, a bounded Planning Brief, and the frozen scope
 * used by review, measurement, and Re-propose.
 *
 * It used to share that job with an `outline-ops` module that redeclared the
 * budgets, the error union, the Area-overview loader and the `preparedRun`
 * redaction. Two copies of the redaction meant one of them could be fixed alone,
 * and that is exactly what happened — `/start` returned a redacted snapshot
 * while `/edit` returned the server-only Planning Brief and RoutingMap for the
 * same store. The redaction now has a single home (`outline-state`'s
 * `publicSnapshot`), the vocabulary another (`planning-result`), and the five
 * lifecycle ops a third (`planning-lifecycle`) — which is *internal*: it is
 * re-exported below so adapters have exactly one module to import, and nothing
 * outside this file may import it directly.
 *
 * Contract:
 *   - Every op returns a {@link PlanningResult}: a fresh public snapshot on
 *     success, or a {@link PlanningError} whose semantic `code` the route maps
 *     to an HTTP status (`bad-request`→400, `not-found`→404, `conflict`→409,
 *     `internal`→500). HTTP status codes never appear here — that mapping lives
 *     at the route (`api/outline/respond.ts`).
 *   - The background runners (planning pipeline, generation batch, single-page
 *     retry, scout-ahead) and the live Coverage reads are injected via
 *     {@link PlanningDeps}, defaulting to the real impls. Tests pass synchronous
 *     fakes so a fire-and-forget spawn cannot race test teardown; the store
 *     itself is imported directly and isolated by `cwd` (a temp dir).
 */

import { resolveAgent as resolveAgentImpl, type ResolveAgentResult } from "@/lib/agents";
import { splitPage } from "@/lib/drift/frontmatter";
import { roleOf } from "./schema";
import { readPage } from "./read";
import { listPagesWithFrontmatter } from "./wiki-pages";
import { areaFilesFromReferences } from "./area-files";
import { buildCoverageGraph, type CoverageGraph } from "./coverage";
import {
  buildPlanningSlices,
  progressByArea,
  selectPlanningSlices,
  type PlanningSlice,
} from "./planning-slices";
import {
  ageFrontier,
  flowLaneBudget,
  markStaleEvidence,
  matchExactFrontier,
  planFlowLane,
  readHandoffFrontier,
  reconcileFrontierSlices,
  seedImportFrontier,
  writeHandoffFrontier,
} from "./handoff-frontier";
import { hashSliceFiles } from "./scout-cache";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlanningBrief } from "./planning-brief";
import { DEFAULT_PAGE_BUDGET } from "./merge-run";
import { isTerminal } from "./outline-phase";
import {
  getState,
  newAbortController,
  patchState,
  publicSnapshot,
  resumePlanningRun,
  recordPlanningPreparation,
  resetState,
  setError,
  transitionPhase,
  type CoverageSnapshot,
  type DraftPage,
  type OutlineStateSnapshot,
  type PlanningBatchInfo,
  type PlanningIntent,
  type PlanningScope,
  type PreparedPlanningRun,
} from "./outline-state";
import { runOutlinePipeline, type RunPipelineOptions } from "./outline-run";
import type { WikiTarget } from "./target";
import { getPlanningDecisions } from "@/lib/projects/registry";
import {
  prunePlanningDecisions,
  type PlanningDecision,
} from "./planning-decisions";
import { readyBacklogDrafts, refreshProposalBacklog } from "./proposal-backlog";
import { activeScoutAheadSliceIds, startScoutAhead } from "./scout-ahead";
import {
  agentError,
  fail,
  ok,
  type PlanningResult,
} from "./planning-result";
import {
  summarizePlanningQueue,
  type PlanningQueueSummary,
} from "./planning-queue";

export const DEFAULT_SCOUT_BUDGET = 8;
export const MAX_PLANNING_BUDGET = 200;
export const MAX_AREA_PLAN_TARGETS = 40;

export type AreaOverviewInfo = {
  id: string | null;
  title: string;
  files: string[];
};

async function loadAreaOverview(wikiDir: string, slug: string): Promise<AreaOverviewInfo | null> {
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

export type PlanningDeps = {
  resolveAgent: (
    agentId: string,
    model?: string,
    effort?: string,
  ) => Promise<ResolveAgentResult>;
  runPipeline: (opts: RunPipelineOptions) => Promise<void>;
  buildCoverageGraph: (target: WikiTarget) => Promise<CoverageGraph>;
  listPages: typeof listPagesWithFrontmatter;
  loadAreaOverview: typeof loadAreaOverview;
  loadDecisions: (cwd: string) => Promise<PlanningDecision[]>;
  runScoutAhead?: typeof startScoutAhead;
};

const defaultDeps: PlanningDeps = {
  resolveAgent: resolveAgentImpl,
  runPipeline: runOutlinePipeline,
  buildCoverageGraph,
  listPages: listPagesWithFrontmatter,
  loadAreaOverview,
  loadDecisions: getPlanningDecisions,
  runScoutAhead: startScoutAhead,
};

/** Redaction lives in `outline-state`; this is only the local name for it. */
const snapshot = publicSnapshot;

function budgets(input: { scoutBudget?: number; pageBudget?: number }):
  | { ok: true; scoutBudget: number; pageBudget: number }
  | { ok: false; result: PlanningResult } {
  const scoutBudget = input.scoutBudget ?? DEFAULT_SCOUT_BUDGET;
  const pageBudget = input.pageBudget ?? DEFAULT_PAGE_BUDGET;
  if (!Number.isInteger(scoutBudget) || scoutBudget < 1) {
    return { ok: false, result: fail("bad-request", "scoutBudget must be a positive integer") };
  }
  if (!Number.isInteger(pageBudget) || pageBudget < 1) {
    return { ok: false, result: fail("bad-request", "pageBudget must be a positive integer") };
  }
  return {
    ok: true,
    scoutBudget: Math.min(scoutBudget, MAX_PLANNING_BUDGET),
    pageBudget: Math.min(pageBudget, MAX_PLANNING_BUDGET),
  };
}

function coverageSnapshot(
  graph: CoverageGraph,
  targets: CoverageGraph["report"]["gaps"],
): CoverageSnapshot {
  return {
    targetFiles: targets.map((gap) => gap.path),
    targetTiers: Object.fromEntries(targets.map((gap) => [gap.path, gap.tier])),
    baseline: graph.report.totals,
    limit: targets.length,
    capturedAt: new Date().toISOString(),
  };
}

function batchInfo(
  graph: CoverageGraph,
  slices: readonly PlanningSlice[],
  targets: CoverageGraph["report"]["gaps"],
): PlanningBatchInfo {
  const targetAreas: Record<string, string> = {};
  for (const gap of targets) if (gap.area) targetAreas[gap.path] = gap.area.id;
  return {
    slicesAnalyzed: slices.length,
    areasAnalyzed: new Set(slices.flatMap((slice) => slice.areaIds)).size,
    gapsConsidered: graph.report.gaps.length,
    targetAreas,
  };
}

function initialize(
  cwd: string,
  existingPages: Awaited<ReturnType<typeof listPagesWithFrontmatter>>,
  scope: PlanningScope,
  preparedRun: PreparedPlanningRun,
  planningDecisions: PlanningDecision[] = [],
  preparationMs = 0,
): void {
  resetState(cwd);
  recordPlanningPreparation(cwd, preparationMs);
  newAbortController(cwd);
  transitionPhase(cwd, "surveying");
  patchState(cwd, {
    existingPages,
    scope,
    preparedRun,
    planningDecisions,
    outcome: undefined,
  });
}

function spawnPipeline(input: {
  cwd: string;
  wikiDir: string;
  existingPages: Awaited<ReturnType<typeof listPagesWithFrontmatter>>;
  preparedRun: PreparedPlanningRun;
  agent: Extract<ResolveAgentResult, { ok: true }>["agent"];
  deps: PlanningDeps;
  reuseSurvey?: boolean;
}): void {
  patchState(input.cwd, {
    runAgent: {
      id: input.agent.id,
      model: input.agent.model,
      effort: input.agent.effort,
    },
  });
  void input.deps
    .runPipeline({
      projectPath: input.cwd,
      agent: input.agent,
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      existingPages: input.existingPages,
      preparedRun: input.preparedRun,
      reuseSurvey: input.reuseSurvey,
    })
    .catch((error) => {
      console.error("[planning-ops] pipeline crashed:", error);
      setError(input.cwd, error instanceof Error ? error.message : String(error));
    });
}

export async function startPlanning(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    intent?: PlanningIntent;
    scoutBudget?: number;
    pageBudget?: number;
  },
  deps: PlanningDeps = defaultDeps,
): Promise<PlanningResult> {
  const preparationStartedAt = Date.now();
  const intent = input.intent ?? { kind: "default" };
  const checkedBudgets = budgets(input);
  if (!checkedBudgets.ok) return checkedBudgets.result;

  const resolved = await deps.resolveAgent(input.agentId, input.model, input.effort);
  if (!resolved.ok) return agentError(resolved);
  const current = getState(input.cwd);
  if (!isTerminal(current.phase)) {
    return fail(
      "conflict",
      `A planning run is already in flight (phase: ${current.phase}). Cancel it first.`,
    );
  }

  let existingPages: Awaited<ReturnType<typeof listPagesWithFrontmatter>>;
  try {
    existingPages = await deps.listPages(input.wikiDir);
  } catch (error) {
    return fail(
      "internal",
      `Failed to list existing Pages: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const fresh = existingPages.length === 0;
  if (fresh && intent.kind === "area") {
    return fail("bad-request", "Area planning requires an established wiki.");
  }
  if (fresh && intent.kind === "discovery") {
    return fail("bad-request", "Discover emerging concepts after the initial wiki exists.");
  }

  if (fresh) {
    const scope: PlanningScope = { kind: "bootstrap" };
    const preparedRun: PreparedPlanningRun = { kind: "bootstrap" };
    initialize(input.cwd, existingPages, scope, preparedRun, [], Date.now() - preparationStartedAt);
    spawnPipeline({ ...input, existingPages, preparedRun, agent: resolved.agent, deps });
    return ok(input.cwd);
  }

  if (intent.kind === "discovery") {
    let graph: CoverageGraph;
    try {
      graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
    } catch (error) {
      return fail(
        "internal",
        `Failed to load wiki context: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const scope: PlanningScope = { kind: "discovery", existingPageCount: existingPages.length };
    const preparedRun: PreparedPlanningRun = {
      kind: "discovery",
      brief: buildPlanningBrief({ map: graph.map }),
      map: graph.map,
    };
    const planningDecisions = prunePlanningDecisions(
      await deps.loadDecisions(input.cwd),
      graph.map,
    );
    initialize(
      input.cwd,
      existingPages,
      scope,
      preparedRun,
      planningDecisions,
      Date.now() - preparationStartedAt,
    );
    spawnPipeline({ ...input, existingPages, preparedRun, agent: resolved.agent, deps });
    return ok(input.cwd);
  }

  let overview: AreaOverviewInfo | null = null;
  if (intent.kind === "area") {
    try {
      overview = await deps.loadAreaOverview(input.wikiDir, intent.slug);
    } catch (error) {
      return fail(
        "internal",
        `Failed to read Area overview: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!overview) return fail("not-found", `No Area overview found for "${intent.slug}".`);
    if (!overview.id) return fail("internal", `Area "${overview.title}" has no Page id.`);
  }

  let graph: CoverageGraph;
  try {
    graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  } catch (error) {
    return fail(
      "internal",
      `Failed to compute Coverage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const overviewFiles = overview ? new Set(overview.files) : null;
  const targetUniverse = overview
    ? graph.report.gaps
        .filter((gap) => overviewFiles!.has(gap.path))
        .slice(0, MAX_AREA_PLAN_TARGETS)
    : graph.report.gaps;
  const planningDecisions = prunePlanningDecisions(
    await deps.loadDecisions(input.cwd),
    graph.map,
  );

  if (targetUniverse.length === 0) {
    const coverage = coverageSnapshot(graph, []);
    const batch: PlanningBatchInfo = {
      slicesAnalyzed: 0,
      areasAnalyzed: overview ? 1 : 0,
      gapsConsidered: graph.report.gaps.length,
      targetAreas: {},
    };
    const scope: PlanningScope = overview
      ? {
          kind: "area",
          coverage,
          batch,
          partitionDrift: graph.report.totals.unmapped > 0,
          parentId: overview.id,
          overviewSlug: (intent as Extract<PlanningIntent, { kind: "area" }>).slug,
          areaTitle: overview.title,
        }
      : {
          kind: "batch",
          coverage,
          batch,
          partitionDrift: graph.report.totals.unmapped > 0,
        };
    const preparedRun: PreparedPlanningRun = {
      kind: overview ? "area" : "batch",
      slices: [],
      pageBudget: checkedBudgets.pageBudget,
      brief: buildPlanningBrief({ map: graph.map }),
      map: graph.map,
    };
    initialize(
      input.cwd,
      existingPages,
      scope,
      preparedRun,
      planningDecisions,
      Date.now() - preparationStartedAt,
    );
    patchState(input.cwd, { outcome: { kind: "no-gaps", ...graph.report.totals } });
    transitionPhase(input.cwd, "summary");
    return ok(input.cwd);
  }

  const repositorySlices = buildPlanningSlices({
    gaps: graph.report.gaps,
    edges: graph.edges,
    areas: graph.report.areas,
    map: graph.map,
  });
  const overviewId = overview?.id;
  const allSlices = overviewId
    ? repositorySlices.filter(
        (slice) => slice.kind === "area" && slice.areaIds.includes(overviewId),
      )
    : repositorySlices;

  /* COD-109: the cross-batch Handoff frontier. At preparation the frontier is
     reconciled against the live slices, selectively staled against changed
     evidence, seeded with mechanical import-boundary entries, exact-matched,
     and asked for a bounded flow lane. Failures fall back to pure breadth —
     the frontier can never break Planning. Area-scoped plans skip the flow
     lane: injecting cross-Area work into an explicit single-Area intent would
     violate the scope the user asked for. */
  let flowSlices: PlanningSlice[] = [];
  if (!overview) {
    try {
      const frontier = await readHandoffFrontier(input.wikiDir);
      const citedPaths = [
        ...new Set([
          ...frontier.entries.flatMap((entry) => entry.citedPaths),
          ...repositorySlices.flatMap((slice) =>
            (slice.frontierEdges ?? []).flatMap((edge) => [edge.from, edge.to]),
          ),
        ]),
      ];
      const hashes = await hashSliceFiles(citedPaths, (path) =>
        readFile(join(input.cwd, path), "utf8"),
      );
      const hashOf = (path: string) => hashes[path] ?? "∅";
      const runId = `run-${Date.now()}`;
      reconcileFrontierSlices(frontier, repositorySlices);
      markStaleEvidence(frontier, hashOf);
      ageFrontier(frontier);
      seedImportFrontier({ frontier, runId, hashOf, slices: repositorySlices });
      matchExactFrontier(frontier);
      const flow = planFlowLane({
        frontier,
        slices: repositorySlices,
        edges: graph.edges,
        liveGaps: new Set(graph.report.gaps.map((gap) => gap.path)),
        budget: flowLaneBudget(checkedBudgets.scoutBudget, true),
      });
      flowSlices = flow.flowSlices;
      // Budgeted-out flow work pauses and stays eligible — never a failure.
      frontier.pendingFlowSliceIds = flow.pendingFlowSliceIds;
      await writeHandoffFrontier(input.wikiDir, frontier);
    } catch (error) {
      console.error("[planning-ops] Handoff frontier preparation failed:", error);
      flowSlices = [];
    }
  }
  const flowIds = new Set(flowSlices.map((slice) => slice.id));
  const selectedBase = overview
    ? allSlices
    : [
        ...flowSlices,
        ...selectPlanningSlices(
          allSlices.filter((slice) => !flowIds.has(slice.id)),
          {
            scoutBudget: Math.max(0, checkedBudgets.scoutBudget - flowSlices.length),
            progress: progressByArea(graph.report.areas),
          },
        ),
      ];

  if (selectedBase.length === 0) {
    return fail("internal", "No Planning slices could be built from the current gaps.");
  }
  const selected = selectedBase;
  const selectedIds = new Set(selected.map((slice) => slice.id));
  const aheadSlices = overview
    ? []
    : selectPlanningSlices(
        allSlices.filter((slice) => !selectedIds.has(slice.id)),
        {
          scoutBudget: checkedBudgets.scoutBudget,
          progress: progressByArea(graph.report.areas),
        },
      );
  const selectedFiles = new Set(selected.flatMap((slice) => slice.seedGaps));
  const targets = targetUniverse.filter((gap) => selectedFiles.has(gap.path));
  const coverage = coverageSnapshot(graph, targets);
  const batch = batchInfo(graph, selected, targets);
  const partitionDrift = graph.report.totals.unmapped > 0;
  let scope: PlanningScope = overview
    ? {
        kind: "area",
        coverage,
        batch,
        partitionDrift,
        parentId: overview.id,
        overviewSlug: (intent as Extract<PlanningIntent, { kind: "area" }>).slug,
        areaTitle: overview.title,
      }
    : { kind: "batch", coverage, batch, partitionDrift };
  let preparedRun: PreparedPlanningRun = {
    kind: overview ? "area" : "batch",
    slices: selected,
    aheadSlices,
    pageBudget: checkedBudgets.pageBudget,
    brief: buildPlanningBrief({
      map: graph.map,
      focusFiles: coverage.targetFiles,
      focusAreaIds: selected.flatMap((slice) => slice.areaIds),
    }),
    map: graph.map,
  };
  let reusableDrafts: DraftPage[] = [];
  let refreshedBacklog: Awaited<ReturnType<typeof refreshProposalBacklog>> = [];
  try {
    refreshedBacklog = await refreshProposalBacklog({
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      map: graph.map,
      liveGapFiles: graph.report.gaps.map((gap) => gap.path),
      slices: repositorySlices,
      decisions: planningDecisions,
      ...(overview?.id ? { forcedParentByArea: { [overview.id]: overview.id } } : {}),
    });
    reusableDrafts = readyBacklogDrafts(
      refreshedBacklog,
      allSlices.map((slice) => slice.id),
      checkedBudgets.pageBudget,
    );
  } catch (error) {
    console.error("[planning-ops] failed to refresh proposal backlog:", error);
  }
  if (reusableDrafts.length > 0) {
    const reusedSliceIds = new Set(
      reusableDrafts.flatMap((draft) => draft.evidence?.sourceSliceIds ?? []),
    );
    const reusedSlices = allSlices.filter((slice) => reusedSliceIds.has(slice.id));
    const reusableFiles = new Set(
      reusableDrafts.flatMap((draft) => draft.evidence?.targetFiles ?? []),
    );
    const reusableTargets = targetUniverse.filter((gap) => reusableFiles.has(gap.path));
    const reusableCoverage = coverageSnapshot(graph, reusableTargets);
    const reusableBatch = batchInfo(graph, reusedSlices, reusableTargets);
    scope = overview
      ? {
          kind: "area",
          coverage: reusableCoverage,
          batch: reusableBatch,
          partitionDrift,
          parentId: overview.id,
          overviewSlug: (intent as Extract<PlanningIntent, { kind: "area" }>).slug,
          areaTitle: overview.title,
        }
      : { kind: "batch", coverage: reusableCoverage, batch: reusableBatch, partitionDrift };
    const readySliceIds = new Set(
      refreshedBacklog
        .filter((entry) => entry.status === "ready")
        .flatMap((entry) => entry.evidence?.sourceSliceIds ?? []),
    );
    const updateSlices = selectPlanningSlices(
      allSlices.filter((slice) => !readySliceIds.has(slice.id)),
      {
        scoutBudget: checkedBudgets.scoutBudget,
        progress: progressByArea(graph.report.areas),
      },
    );
    preparedRun = {
      kind: overview ? "area" : "batch",
      slices: reusedSlices,
      aheadSlices: updateSlices,
      pageBudget: checkedBudgets.pageBudget,
      brief: buildPlanningBrief({
        map: graph.map,
        focusFiles: reusableCoverage.targetFiles,
        focusAreaIds: reusedSlices.flatMap((slice) => slice.areaIds),
      }),
      map: graph.map,
    };
  }
  initialize(
    input.cwd,
    existingPages,
    scope,
    preparedRun,
    planningDecisions,
    Date.now() - preparationStartedAt,
  );
  if (reusableDrafts.length > 0) {
    patchState(input.cwd, { draftPages: reusableDrafts, outcome: undefined });
    transitionPhase(input.cwd, "outlining");
    transitionPhase(input.cwd, "review");
    if (
      deps.runScoutAhead &&
      (preparedRun.kind === "batch" || preparedRun.kind === "area") &&
      preparedRun.aheadSlices?.length
    ) {
      void deps.runScoutAhead({
        projectPath: input.cwd,
        agent: resolved.agent,
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        slices: preparedRun.aheadSlices,
        pageBudget: checkedBudgets.pageBudget,
        generation: Promise.resolve(),
        persistTelemetry: false,
      }).catch((error) => {
        console.error("[planning-ops] queue refresh failed (non-fatal):", error);
      });
    }
    return ok(input.cwd);
  }
  spawnPipeline({ ...input, existingPages, preparedRun, agent: resolved.agent, deps });
  return ok(input.cwd);
}

const emptyQueueSummary = (remainingLiveGaps = 0): PlanningQueueSummary => ({
  readyProposals: 0,
  staleProposals: 0,
  staleSlices: 0,
  updatingSlices: 0,
  areasRepresented: 0,
  targetGapsRepresented: 0,
  remainingLiveGaps,
});

/** Agent-free product summary for the established-wiki Plan entry surface. */
export async function inspectPlanningQueue(
  input: { cwd: string; wikiDir: string },
  deps: Pick<PlanningDeps, "buildCoverageGraph" | "listPages" | "loadDecisions"> = defaultDeps,
): Promise<PlanningQueueSummary> {
  const pages = await deps.listPages(input.wikiDir);
  if (pages.length === 0) return emptyQueueSummary();
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  if (graph.report.gaps.length === 0) return emptyQueueSummary();
  const slices = buildPlanningSlices({
    gaps: graph.report.gaps,
    edges: graph.edges,
    areas: graph.report.areas,
    map: graph.map,
  });
  const decisions = prunePlanningDecisions(await deps.loadDecisions(input.cwd), graph.map);
  const entries = await refreshProposalBacklog({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    map: graph.map,
    liveGapFiles: graph.report.gaps.map((gap) => gap.path),
    slices,
    decisions,
  });
  return summarizePlanningQueue({
    entries,
    eligibleSliceIds: slices.map((slice) => slice.id),
    liveGapFiles: graph.report.gaps.map((gap) => gap.path),
    updatingSliceIds: activeScoutAheadSliceIds(input.cwd),
  });
}

export async function reproposePlanning(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
  },
  deps: PlanningDeps = defaultDeps,
): Promise<PlanningResult> {
  const resolved = await deps.resolveAgent(input.agentId, input.model, input.effort);
  if (!resolved.ok) return agentError(resolved);
  const state = getState(input.cwd);
  if (state.phase !== "review" && state.phase !== "error") {
    return fail(
      "conflict",
      `Cannot re-propose in phase "${state.phase}". Re-propose is only valid from review or error.`,
    );
  }
  if (!state.preparedRun) return fail("conflict", "No frozen Planning scope is available.");
  if (
    (state.preparedRun.kind === "bootstrap" || state.preparedRun.kind === "discovery") &&
    !state.surveyMarkdown
  ) {
    return fail("conflict", "No completed Survey is available for Re-propose.");
  }

  newAbortController(input.cwd);
  resumePlanningRun(input.cwd);
  patchState(input.cwd, {
    draftPages: [],
    scouts: undefined,
    outlineStdout: "",
    outlineAttempt: 0,
    outlineErrors: [],
    errorMessage: undefined,
    outcome: undefined,
  });
  transitionPhase(input.cwd, "outlining");
  spawnPipeline({
    ...input,
    existingPages: state.existingPages,
    preparedRun: state.preparedRun,
    agent: resolved.agent,
    deps,
    reuseSurvey: true,
  });
  return ok(input.cwd);
}

export function planningSnapshot(cwd: string): OutlineStateSnapshot {
  return snapshot(cwd);
}

/* ------------------------------------------------------------------------ */
/* The lifecycle ops                                                          */
/*                                                                            */
/* Declared in `planning-lifecycle` and re-exported here so that this module  */
/* is the whole Planning Interface. Adapters import from `planning-ops` only;  */
/* splitting the file is an implementation detail, not a second seam.         */
/* ------------------------------------------------------------------------ */

export {
  approveOutlineWithBacklog,
  cancelOutlineWithThroughput,
  coveragePlanResult,
  editOutline,
  retryOutlinePage,
  type CoverageResultOp,
  type EditAction,
} from "./planning-lifecycle";

export type {
  PlanningError,
  PlanningErrorCode,
  PlanningResult,
} from "./planning-result";
