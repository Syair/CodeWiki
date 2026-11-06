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

import { resolveAgent as resolveAgentImpl, type ResolveAgentResult } from "@/lib/agents/resolve";
import { processGlobal } from "@/lib/util/process-global";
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
import { newBatchRunId, prepareFrontierBatch } from "./handoff-frontier";
import { buildPlanningBrief } from "./planning-brief";
import {
  DEFAULT_PAGE_BUDGET,
  DEFAULT_SCOUT_BUDGET,
  MAX_PAGE_BUDGET,
  MAX_SCOUT_BUDGET,
  type PlanningDecision,
} from "./planning-contract";
import { isPrePublicationPhase, isTerminal } from "./outline-phase";
import {
  getState,
  newAbortController,
  patchState,
  publicSnapshot,
  resumePlanningRun,
  resetState,
  setError,
  transitionPhase,
  type CoverageSnapshot,
  type DraftPage,
  type OutlineStateSnapshot,
  type PlanningBatchInfo,
  type PlanningIntent,
  type PlanningOutcome,
  type PlanningScope,
  type PreparedPlanningRun,
} from "./outline-state";
import { recordPlanningThroughput } from "./planning-throughput-service";
import { runOutlinePipeline, type RunPipelineOptions } from "./outline-run";
import type { WikiTarget } from "./target";
import { getPlanningDecisions } from "./planning-decision-store";
import { prunePlanningDecisions } from "./planning-decisions";
import { readyBacklogDrafts, refreshProposalBacklog } from "./proposal-backlog";
import {
  createProjectAgentTelemetry,
  type ProjectAgentTelemetry,
} from "./agent-telemetry";
import { activeScoutAheadSliceIds, runScoutAhead } from "./scout-ahead";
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
  resolveAgent: typeof resolveAgentImpl;
  runPipeline: (opts: RunPipelineOptions) => Promise<void>;
  buildCoverageGraph: (target: WikiTarget) => Promise<CoverageGraph>;
  listPages: typeof listPagesWithFrontmatter;
  loadAreaOverview: typeof loadAreaOverview;
  loadDecisions: (cwd: string) => Promise<PlanningDecision[]>;
  runScoutAhead?: typeof runScoutAhead;
};

const defaultDeps: PlanningDeps = {
  resolveAgent: resolveAgentImpl,
  runPipeline: runOutlinePipeline,
  buildCoverageGraph,
  listPages: listPagesWithFrontmatter,
  loadAreaOverview,
  loadDecisions: getPlanningDecisions,
  runScoutAhead,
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
    scoutBudget: Math.min(scoutBudget, MAX_SCOUT_BUDGET),
    // Every proposal schema caps one response at the largest review batch, so
    // a larger page budget could only over-fill the batch from the backlog.
    pageBudget: Math.min(pageBudget, MAX_PAGE_BUDGET),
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
  recordPlanningThroughput(cwd, { kind: "preparation", durationMs: preparationMs });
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
  telemetry: ProjectAgentTelemetry;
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
      telemetry: input.telemetry,
    })
    .catch((error) => {
      console.error("[planning-ops] pipeline crashed:", error);
      setError(input.cwd, error instanceof Error ? error.message : String(error));
    });
}

/**
 * What a Planning intent would prepare, before anything is started (COD-175).
 *
 * Resolution and starting used to be one 370-line function, so the only way to
 * learn what a plan *would* do was to run it — and the four constructions of
 * Planning Scope and prepared run that lived inside it drifted apart, most
 * visibly in how each spent its slice budget.
 *
 * This is that half, named and callable on its own. It writes no run state:
 * no `resetState`, no abort controller, no phase transition, no pipeline. It
 * reads live Coverage, reconciles the Handoff frontier and the proposal
 * backlog — maintenance those structures owe regardless of who asked — and
 * returns the decision.
 */
export type ResolvedPlanningIntent =
  | { ok: false; result: PlanningResult }
  | {
      ok: true;
      /**
       * What starting this resolution does:
       *   `pipeline`   — run the Agent pipeline over `preparedRun`.
       *   `no-gaps`    — nothing to plan; land straight on the summary.
       *   `warm-queue` — reusable proposals already exist; go to review and
       *                  scout ahead for the next batch (ADR-0035).
       */
      start: "pipeline" | "no-gaps" | "warm-queue";
      existingPages: Awaited<ReturnType<typeof listPagesWithFrontmatter>>;
      scope: PlanningScope;
      preparedRun: PreparedPlanningRun;
      planningDecisions: PlanningDecision[];
      /** Terminal outcome to stamp; only for `no-gaps`. */
      outcome?: PlanningOutcome;
      /** Proposals to seed review with; only for `warm-queue`. */
      reusableDrafts: DraftPage[];
      pageBudget: number;
      preparationMs: number;
    };

/**
 * How many slices a lane may scout.
 *
 * The one place the budget is spent, because the two lanes spend it
 * differently and used to say so only by arithmetic at their call sites. A
 * foreground batch pays for its flow lane out of the same budget — the
 * Handoff-driven slices are scouted, so they count — while the speculative
 * ahead-lane and a warm-queue replan each start from the full budget: they are
 * separate rounds of work, not the remainder of this one.
 */
function sliceBudget(
  total: number,
  lane: "foreground" | "ahead" | "warm-queue",
  flowSlices = 0,
): number {
  return lane === "foreground" ? Math.max(0, total - flowSlices) : total;
}

export async function resolvePlanningIntent(
  input: {
    cwd: string;
    wikiDir: string;
    intent?: PlanningIntent;
    scoutBudget?: number;
    pageBudget?: number;
  },
  deps: PlanningDeps = defaultDeps,
): Promise<ResolvedPlanningIntent> {
  const preparationStartedAt = Date.now();
  const intent = input.intent ?? { kind: "default" };
  const checkedBudgets = budgets(input);
  if (!checkedBudgets.ok) return { ok: false, result: checkedBudgets.result };

  const elapsed = () => Date.now() - preparationStartedAt;
  const resolved = (
    start: "pipeline" | "no-gaps" | "warm-queue",
    parts: {
      existingPages: Awaited<ReturnType<typeof listPagesWithFrontmatter>>;
      scope: PlanningScope;
      preparedRun: PreparedPlanningRun;
      planningDecisions?: PlanningDecision[];
      outcome?: PlanningOutcome;
      reusableDrafts?: DraftPage[];
    },
  ): ResolvedPlanningIntent => ({
    ok: true,
    start,
    existingPages: parts.existingPages,
    scope: parts.scope,
    preparedRun: parts.preparedRun,
    planningDecisions: parts.planningDecisions ?? [],
    ...(parts.outcome ? { outcome: parts.outcome } : {}),
    reusableDrafts: parts.reusableDrafts ?? [],
    pageBudget: checkedBudgets.pageBudget,
    preparationMs: elapsed(),
  });
  const refuse = (
    code: Parameters<typeof fail>[0],
    message: string,
  ): ResolvedPlanningIntent => ({ ok: false, result: fail(code, message) });

  let existingPages: Awaited<ReturnType<typeof listPagesWithFrontmatter>>;
  try {
    existingPages = await deps.listPages(input.wikiDir);
  } catch (error) {
    return refuse(
      "internal",
      `Failed to list existing Pages: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const fresh = existingPages.length === 0;
  if (fresh && intent.kind === "area") {
    return refuse("bad-request", "Area planning requires an established wiki.");
  }
  if (fresh && intent.kind === "discovery") {
    return refuse("bad-request", "Discover emerging concepts after the initial wiki exists.");
  }

  if (fresh) {
    return resolved("pipeline", {
      existingPages,
      scope: { kind: "bootstrap" },
      preparedRun: { kind: "bootstrap" },
    });
  }

  if (intent.kind === "discovery") {
    let graph: CoverageGraph;
    try {
      graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
    } catch (error) {
      return refuse(
        "internal",
        `Failed to load wiki context: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return resolved("pipeline", {
      existingPages,
      scope: { kind: "discovery", existingPageCount: existingPages.length },
      preparedRun: {
        kind: "discovery",
        brief: buildPlanningBrief({ map: graph.map }),
        map: graph.map,
      },
      planningDecisions: prunePlanningDecisions(
        await deps.loadDecisions(input.cwd),
        graph.map,
      ),
    });
  }

  let overview: AreaOverviewInfo | null = null;
  if (intent.kind === "area") {
    try {
      overview = await deps.loadAreaOverview(input.wikiDir, intent.slug);
    } catch (error) {
      return refuse(
        "internal",
        `Failed to read Area overview: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!overview) return refuse("not-found", `No Area overview found for "${intent.slug}".`);
    if (!overview.id) return refuse("internal", `Area "${overview.title}" has no Page id.`);
  }

  let graph: CoverageGraph;
  try {
    graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  } catch (error) {
    return refuse(
      "internal",
      `Failed to compute Coverage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const overviewSlug = (intent as Extract<PlanningIntent, { kind: "area" }>).slug;
  const partitionDrift = graph.report.totals.unmapped > 0;
  /** The one construction of Planning Scope for a batch or Area plan. */
  const planningScope = (
    coverage: CoverageSnapshot,
    batch: PlanningBatchInfo,
  ): PlanningScope =>
    overview
      ? {
          kind: "area",
          coverage,
          batch,
          partitionDrift,
          parentId: overview.id!,
          overviewSlug,
          areaTitle: overview.title,
        }
      : { kind: "batch", coverage, batch, partitionDrift };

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
    return resolved("no-gaps", {
      existingPages,
      scope: planningScope(coverageSnapshot(graph, []), {
        slicesAnalyzed: 0,
        areasAnalyzed: overview ? 1 : 0,
        gapsConsidered: graph.report.gaps.length,
        targetAreas: {},
      }),
      preparedRun: {
        kind: overview ? "area" : "batch",
        slices: [],
        pageBudget: checkedBudgets.pageBudget,
        brief: buildPlanningBrief({ map: graph.map }),
        map: graph.map,
      },
      planningDecisions,
      outcome: { kind: "no-gaps", ...graph.report.totals },
    });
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
  const progress = progressByArea(graph.report.areas);

  /* COD-109/COD-168: the cross-batch Handoff frontier. One call owns reading
     the frontier, reconciling against the live slices, staling changed
     evidence, aging, seeding mechanical import entries, exact matching, and
     persisting - including the required order between them, and the ADR-0046
     rule that an Area-scoped plan gets no flow lane. The id minted here is
     carried to completion so the batch is one observed run. */
  const frontierRunId = newBatchRunId();
  const { flowSlices } = await prepareFrontierBatch({
    wikiDir: input.wikiDir,
    cwd: input.cwd,
    runId: frontierRunId,
    scope: overview ? "area" : "batch",
    slices: repositorySlices,
    edges: graph.edges,
    liveGaps: new Set(graph.report.gaps.map((gap) => gap.path)),
    scoutBudget: checkedBudgets.scoutBudget,
  });
  const flowIds = new Set(flowSlices.map((slice) => slice.id));
  const selected = overview
    ? allSlices
    : [
        ...flowSlices,
        ...selectPlanningSlices(
          allSlices.filter((slice) => !flowIds.has(slice.id)),
          {
            scoutBudget: sliceBudget(
              checkedBudgets.scoutBudget,
              "foreground",
              flowSlices.length,
            ),
            progress,
          },
        ),
      ];

  if (selected.length === 0) {
    return refuse("internal", "No Planning slices could be built from the current gaps.");
  }
  const selectedIds = new Set(selected.map((slice) => slice.id));
  const aheadSlices = overview
    ? []
    : selectPlanningSlices(allSlices.filter((slice) => !selectedIds.has(slice.id)), {
        scoutBudget: sliceBudget(checkedBudgets.scoutBudget, "ahead"),
        progress,
      });
  const selectedFiles = new Set(selected.flatMap((slice) => slice.seedGaps));
  const targets = targetUniverse.filter((gap) => selectedFiles.has(gap.path));
  const coldCoverage = coverageSnapshot(graph, targets);

  // ADR-0035: proposals that survived a restart and still validate can go
  // straight to review, turning this start into a warm-queue replan.
  let refreshedBacklog: Awaited<ReturnType<typeof refreshProposalBacklog>> = [];
  let reusableDrafts: DraftPage[] = [];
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

  if (reusableDrafts.length === 0) {
    return resolved("pipeline", {
      existingPages,
      scope: planningScope(coldCoverage, batchInfo(graph, selected, targets)),
      preparedRun: {
        kind: overview ? "area" : "batch",
        slices: selected,
        aheadSlices,
        pageBudget: checkedBudgets.pageBudget,
        brief: buildPlanningBrief({
          map: graph.map,
          focusFiles: coldCoverage.targetFiles,
          focusAreaIds: selected.flatMap((slice) => slice.areaIds),
        }),
        map: graph.map,
        // Carried to completion so both halves of this batch stamp one
        // observation (COD-168). Present for an Area run too: it prepares no
        // flow lane, but the Handoffs its scouts emit still fold in at the end.
        frontierRunId,
      },
      planningDecisions,
    });
  }

  const reusedSliceIds = new Set(
    reusableDrafts.flatMap((draft) => draft.evidence?.sourceSliceIds ?? []),
  );
  const reusedSlices = allSlices.filter((slice) => reusedSliceIds.has(slice.id));
  const reusableFiles = new Set(
    reusableDrafts.flatMap((draft) => draft.evidence?.targetFiles ?? []),
  );
  const reusableTargets = targetUniverse.filter((gap) => reusableFiles.has(gap.path));
  const reusableCoverage = coverageSnapshot(graph, reusableTargets);
  const readySliceIds = new Set(
    refreshedBacklog
      .filter((entry) => entry.status === "ready")
      .flatMap((entry) => entry.evidence?.sourceSliceIds ?? []),
  );
  return resolved("warm-queue", {
    existingPages,
    scope: planningScope(
      reusableCoverage,
      batchInfo(graph, reusedSlices, reusableTargets),
    ),
    preparedRun: {
      kind: overview ? "area" : "batch",
      slices: reusedSlices,
      aheadSlices: selectPlanningSlices(
        allSlices.filter((slice) => !readySliceIds.has(slice.id)),
        { scoutBudget: sliceBudget(checkedBudgets.scoutBudget, "warm-queue"), progress },
      ),
      pageBudget: checkedBudgets.pageBudget,
      brief: buildPlanningBrief({
        map: graph.map,
        focusFiles: reusableCoverage.targetFiles,
        focusAreaIds: reusedSlices.flatMap((slice) => slice.areaIds),
      }),
      map: graph.map,
    },
    planningDecisions,
    reusableDrafts,
  });
}

/**
 * Projects with a start between its phase check and the state write that
 * publishes the run.
 *
 * The phase check alone does not exclude a second start: resolution reads live
 * Coverage, builds slices and a Planning Brief, and only *then* calls
 * `initialize` — so two tabs clicking Start both observe a terminal phase, both
 * prepare, and the second `resetState` supersedes the first, burning the Survey
 * the first one had already begun. The claim is taken synchronously right after
 * the check, which closes that window.
 *
 * In-memory and unreplicated on purpose: one Node process owns a wiki
 * (ADR-0011), so a process-global Set is the whole mutual exclusion — held
 * where the run store holds its runs, since every route is its own bundle.
 */
const preparingProjects = processGlobal("planning.preparing", () => new Set<string>());

/**
 * Start a Planning run: resolve the intent, then act on it. Everything that
 * decides *what* would run lives in {@link resolvePlanningIntent}; what is
 * left here is claiming the Agent, refusing a run that is already in flight,
 * and writing the run state the resolution describes.
 */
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
  // One sink and one pool for the run and any lane beside it (COD-172).
  const telemetry = createProjectAgentTelemetry({ projectPath: input.cwd });
  const agent = await deps.resolveAgent({
    agentId: input.agentId,
    model: input.model,
    effort: input.effort,
    policy: { capacityKey: input.cwd, onCall: telemetry.onCall },
  });
  if (!agent.ok) return agentError(agent);
  const current = getState(input.cwd);
  if (!isTerminal(current.phase)) {
    return fail(
      "conflict",
      `A planning run is already in flight (phase: ${current.phase}). Cancel it first.`,
    );
  }
  if (preparingProjects.has(input.cwd)) {
    return fail(
      "conflict",
      "A planning run is already being prepared for this project. Wait for it to start, or cancel it first.",
    );
  }
  preparingProjects.add(input.cwd);

  try {
    const resolution = await resolvePlanningIntent(input, deps);
    if (!resolution.ok) return resolution.result;

    const { existingPages, scope, preparedRun, planningDecisions } = resolution;
    initialize(
      input.cwd,
      existingPages,
      scope,
      preparedRun,
      planningDecisions,
      resolution.preparationMs,
    );

    if (resolution.start === "no-gaps") {
      patchState(input.cwd, { outcome: resolution.outcome });
      transitionPhase(input.cwd, "summary");
      return ok(input.cwd);
    }

    if (resolution.start === "warm-queue") {
      patchState(input.cwd, { draftPages: resolution.reusableDrafts, outcome: undefined });
      transitionPhase(input.cwd, "outlining");
      transitionPhase(input.cwd, "review");
      if (
        deps.runScoutAhead &&
        (preparedRun.kind === "batch" || preparedRun.kind === "area") &&
        preparedRun.aheadSlices?.length
      ) {
        void deps.runScoutAhead({
          projectPath: input.cwd,
          agent: agent.agent,
          cwd: input.cwd,
          wikiDir: input.wikiDir,
          slices: preparedRun.aheadSlices,
          pageBudget: resolution.pageBudget,
          generation: Promise.resolve(),
          persistTelemetry: false,
        }).catch((error) => {
          console.error("[planning-ops] queue refresh failed (non-fatal):", error);
        });
      }
      return ok(input.cwd);
    }

    spawnPipeline({
      ...input,
      existingPages,
      preparedRun,
      agent: agent.agent,
      telemetry,
      deps,
    });
    return ok(input.cwd);
  } finally {
    // Released on every exit, including a resolution that failed before any
    // state was written — otherwise a preparation error would wedge the
    // project against every later start.
    preparingProjects.delete(input.cwd);
  }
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
  const telemetry = createProjectAgentTelemetry({ projectPath: input.cwd });
  const resolved = await deps.resolveAgent({
    agentId: input.agentId,
    model: input.model,
    effort: input.effort,
    policy: { capacityKey: input.cwd, onCall: telemetry.onCall },
  });
  if (!resolved.ok) return agentError(resolved);
  const state = getState(input.cwd);
  if (state.phase !== "review" && state.phase !== "error") {
    return fail(
      "conflict",
      `Cannot re-propose in phase "${state.phase}". Re-propose is only valid from review or error.`,
    );
  }
  if (state.phase === "error") {
    // `setError` records the phase that failed. A failure in `batching` or
    // `categorizing` has already published approved Pages; going back to
    // `outlining` from there would let a second approval regenerate them. When
    // the failed phase was never recorded (a state carried across a dev hot
    // reload), a non-empty batch is the same evidence the error view uses.
    const failedIn = state.errorPhase ?? (state.batch.length > 0 ? "batching" : undefined);
    if (failedIn && !isPrePublicationPhase(failedIn)) {
      return fail(
        "conflict",
        `Cannot re-propose a run that failed during "${failedIn}": its approved pages were already written to the wiki. ` +
          "Start over to plan a new run, or open the Drift page to review the pages it published.",
      );
    }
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
    cancelled: undefined,
    outcome: undefined,
  });
  transitionPhase(input.cwd, "outlining");
  spawnPipeline({
    ...input,
    existingPages: state.existingPages,
    preparedRun: state.preparedRun,
    agent: resolved.agent,
    telemetry,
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
  retryOutlineCategorization,
  retryOutlinePage,
  type CoverageResultOp,
  type EditAction,
} from "./planning-lifecycle";

export type {
  PlanningError,
  PlanningErrorCode,
  PlanningResult,
} from "./planning-result";
