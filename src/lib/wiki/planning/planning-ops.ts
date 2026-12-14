/**
 * Lifecycle-aware Planning Module.
 *
 * This is the one deep Interface between HTTP/UI adapters and Planning's
 * implementation, and the only one: every
 * `/api/outline/*` route that acts dispatches through an op answered here
 * (`/state` only reads, through `outline-state`'s redacting `publicSnapshot`).
 * Callers state an intent; the Module resolves wiki lifecycle, live Coverage,
 * deterministic slices, a bounded Planning Brief, and the frozen scope used by
 * review, measurement, and Re-propose.
 *
 * The `preparedRun` redaction has a single home (`outline-state`'s
 * `publicSnapshot`) and the result vocabulary another (`planning-result`): two
 * copies of the redaction would let one of them be fixed alone.
 * Starting a run and the lifecycle ops that follow it (approve, retry, cancel,
 * edit, measure) live together here because they change together; the
 * Planning-decision ops sit beside their store and are re-exported, so
 * adapters have exactly one module to import.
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

import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { resolveAgent as resolveAgentImpl, type ResolveAgentResult } from "@/lib/agents/resolve";
import { processGlobal } from "@/lib/util/process-global";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { roleOf } from "@/lib/wiki/page/schema";
import { readPage } from "@/lib/wiki/store/read";
import { verifyCheckout } from "@/lib/wiki/store/checkout-guard";
import { listPagesWithFrontmatter } from "@/lib/wiki/store/wiki-pages";
import { areaFilesFromReferences } from "./area-files";
import { buildCoverageGraph, type CoverageGraph } from "@/lib/wiki/coverage/coverage";
import {
  buildPlanningSlices,
  progressByArea,
  selectPlanningSlices,
  type PlanningSlice,
} from "./planning-slices";
import { newBatchRunId, prepareFrontierBatch } from "./handoff-frontier";
import { briefFeatureMap, buildPlanningBrief } from "./planning-brief";
import { bindPublished } from "@/lib/wiki/map-integrator/binding";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";
import { readFeaturePlan, type FeaturePlanRequest } from "./feature-plan";
import {
  DEFAULT_PAGE_BUDGET,
  DEFAULT_SCOUT_BUDGET,
  MAX_PAGE_BUDGET,
  MAX_PROPOSED_TITLE_CHARS,
  MAX_SCOUT_BUDGET,
  isScoutPlan,
  type PlanningDecision,
} from "./planning-contract";
import { isPrePublicationPhase, isTerminal } from "./outline-phase";
import type { PageType } from "@/lib/wiki/page/schema";
import { runBatch, retryOnePage, type StartBatchOptions } from "./outline-batch";
import { categorizationOutcome, runCategorization } from "@/lib/wiki/categories/categorize-run";
import { buildCoverageReport, type CoverageReport } from "@/lib/wiki/coverage/coverage";
import { computeCoveragePlanResult, type CoveragePlanResult } from "./coverage-result";
import { persistPlanningThroughput } from "./planning-throughput-service";
import { transitionProposals } from "./proposal-backlog";
import { cancelScoutAhead } from "./scout-ahead";
import {
  addDraftPage,
  cancelledBatchPage,
  coverageFromScope,
  getAbortController,
  getState,
  reviewRevision,
  newAbortController,
  patchBatchPage,
  patchDraftPage,
  patchState,
  removeDraftPage,
  resumePlanningRun,
  resetState,
  reviveAbortController,
  setCancelled,
  setError,
  transitionPhase,
  type BatchPageState,
  type CoverageSnapshot,
  type DraftPage,
  type PlanningBatchInfo,
  type PlanningOutcome,
  type PlanningScope,
  type PreparedPlanningRun,
} from "./outline-state";
import type { PlanningIntent } from "@/lib/wiki/page/page-url";
import { recordPlanningThroughput } from "./planning-throughput-service";
import { runOutlinePipeline, type RunPipelineOptions } from "./outline-run";
import type { WikiTarget } from "@/lib/wiki/store/target";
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
  type PlanningError,
  type PlanningResult,
} from "./planning-result";
import {
  summarizePlanningQueue,
  type PlanningQueueSummary,
} from "./planning-queue";

export const MAX_AREA_PLAN_TARGETS = 40;

type AreaOverviewInfo = {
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

const defaultLifecycleDeps: PlanningLifecycleDeps = {
  resolveAgent: resolveAgentImpl,
  runBatch,
  retryOnePage,
  buildCoverage: buildCoverageReport,
  buildCoverageGraph,
  runScoutAhead,
  runCategorization,
};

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
 * Resolution is separate from starting, so what a plan *would* do can be
 * learned without running it. It writes no run state:
 * no `resetState`, no abort controller, no phase transition, no pipeline. It
 * reads live Coverage, reconciles the Handoff frontier and the proposal
 * backlog — maintenance those structures owe regardless of who asked — and
 * returns the decision.
 */
type ResolvedPlanningIntent =
  | { ok: false; result: PlanningResult }
  | {
      ok: true;
      /**
       * What starting this resolution does:
       *   `pipeline`   — run the Agent pipeline over `preparedRun`.
       *   `no-gaps`    — nothing to plan; land straight on the summary.
       *   `warm-queue` — reusable proposals already exist; go to review and
       *                  scout ahead for the next batch.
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
 * How many breadth slices a foreground batch may scout. It pays for its flow
 * lane out of the same budget — the Handoff-driven slices are scouted, so they
 * count — while the speculative ahead-lane and a warm-queue replan each start
 * from the full budget: they are separate rounds of work, not the remainder of
 * this one.
 */
function foregroundSliceBudget(total: number, flowSlices: number): number {
  return Math.max(0, total - flowSlices);
}

export async function resolvePlanningIntent(
  input: {
    rotateAfter?: string;
    initialFeature?: Pick<FeaturePlanRequest, "featureId" | "token">;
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
  // A second tab may have finished bootstrap since this form was opened.
  // Its "Build initial wiki" click must never launch a Coverage batch.
  if (input.initialFeature) {
    const { featureId, token } = input.initialFeature;
    const read = fresh && intent.kind === "default" && await readFeaturePlan(input.wikiDir, featureId);
    if (!read || read.plan.token !== token || read.plan.pageCount || read.plan.complete) {
      return refuse("conflict", "The wiki or Feature changed. Reload before planning this Page.");
    }
    return resolved("pipeline", {
      existingPages,
      scope: { kind: "bootstrap", feature: { featureId, name: read.plan.name, href: read.plan.href } },
      preparedRun: { kind: "bootstrap" },
    });
  }
  // Read once for every brief this resolution builds.
  const featureMap = fresh ? null : await briefFeatureMap(input.wikiDir);
  const rotateAfter = input.rotateAfter;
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
        brief: buildPlanningBrief({ map: graph.map, featureMap, rotateAfter }),
        map: graph.map,
      },
      planningDecisions: prunePlanningDecisions(
        await deps.loadDecisions(input.cwd),
        graph.map,
      ),
    });
  }

  let overview: (AreaOverviewInfo & { slug: string }) | null = null;
  if (intent.kind === "area") {
    try {
      const info = await deps.loadAreaOverview(input.wikiDir, intent.slug);
      overview = info ? { ...info, slug: intent.slug } : null;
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
          overviewSlug: overview.slug,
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
        brief: buildPlanningBrief({ map: graph.map, featureMap, rotateAfter, focusFiles: overview?.files }),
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
     persisting - including the required order between them, and the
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
            scoutBudget: foregroundSliceBudget(checkedBudgets.scoutBudget, flowSlices.length),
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
        scoutBudget: checkedBudgets.scoutBudget,
        progress,
      });
  const selectedFiles = new Set(selected.flatMap((slice) => slice.seedGaps));
  const targets = targetUniverse.filter((gap) => selectedFiles.has(gap.path));
  const coldCoverage = coverageSnapshot(graph, targets);

  // Proposals that survived a restart and still validate can go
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
          rotateAfter,
          focusAreaIds: selected.flatMap((slice) => slice.areaIds),
          featureMap,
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
        { scoutBudget: checkedBudgets.scoutBudget, progress },
      ),
      pageBudget: checkedBudgets.pageBudget,
      brief: buildPlanningBrief({
        map: graph.map,
        focusFiles: reusableCoverage.targetFiles,
        rotateAfter,
        focusAreaIds: reusedSlices.flatMap((slice) => slice.areaIds),
        featureMap,
      }),
      map: graph.map,
      // The frontier was aged under this id above; a replan that runs the
      // pipeline over this scope completes under it too (COD-168).
      frontierRunId,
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
 * In-memory and unreplicated on purpose: one Node process owns a wiki, so a process-global Set is the whole mutual exclusion — held
 * where the run store holds its runs, since every route is its own bundle.
 */
const preparingProjects = processGlobal("planning.preparing", () => new Set<string>());

const changedFeature = () => fail("conflict",
  "The Feature or its candidate Pages changed. Reload to review the latest map. No Pages were queued.");

/** Neither reuse nor preparing a single reviewed proposal needs an Agent. */
export async function planFeature(
  input: FeaturePlanRequest & { cwd: string; wikiDir: string },
): Promise<PlanningResult> {
  const { cwd, wikiDir, featureId } = input;
  if (!isTerminal(getState(cwd).phase) || preparingProjects.has(cwd)) {
    return fail("conflict", "Finish the current Planning run before starting another.");
  }
  preparingProjects.add(cwd);
  try {
    const read = await readFeaturePlan(wikiDir, featureId);
    if (!read || read.plan.token !== input.token || read.plan.complete) return changedFeature();
    const { expectation, current, plan } = read;
    if (input.mode === "reuse") {
      const page = read.candidates.find(p => p.id === input.pageId);
      if (!page) return changedFeature();
      await verifyCheckout();
      const result = await bindPublished({
        cwd, wikiDir, authority: "human", expectation,
        targets: [{ featureId, pageId: page.id, slug: page.slug, revision: page.revision, linkPage: true }],
      });
      const outcome = result.outcomes[0];
      return outcome.state === "refused" ? fail("conflict", outcome.message) : ok(cwd);
    }
    if (!read.draft || (plan.blocked && !plan.canRename)) return fail("conflict", plan.blocked ?? "Review the Feature first.");
    const title = input.title?.trim() ?? read.draft.title;
    if (!title || title.length > MAX_PROPOSED_TITLE_CHARS) return fail("bad-request", "Choose a valid Page title.");
    const collision = read.titleConflict(title);
    if (collision) return fail("conflict", collision);
    const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
    const brief = buildPlanningBrief({
      map, featureMap: read.map, featureId,
      focusFiles: read.draft.candidate_references.map(ref => ref.path),
    });
    if (!brief.features || brief.features.targetOmitted) {
      return fail("conflict", "The selected Feature does not fit in the Planning brief. Shorten it or reuse a Page.");
    }
    await verifyCheckout();
    if (!isTerminal(getState(cwd).phase)) return fail("conflict", "Another Planning run started.");
    initialize(cwd, current, {
      kind: "feature", featureId, name: plan.name, href: plan.href, token: plan.token,
    }, { kind: "feature", brief, map });
    patchState(cwd, { featureBinding: expectation });
    addDraftPage(cwd, { origin: "user", ...read.draft, title });
    transitionPhase(cwd, "outlining");
    transitionPhase(cwd, "review");
    return ok(cwd);
  } finally {
    preparingProjects.delete(cwd);
  }
}

/**
 * Start a Planning run: resolve the intent, then act on it. Everything that
 * decides *what* would run lives in {@link resolvePlanningIntent}; what is
 * left here is claiming the Agent, refusing a run that is already in flight,
 * and writing the run state the resolution describes.
 */
export async function startPlanning(
  input: {
    initialFeature?: Pick<FeaturePlanRequest, "featureId" | "token">;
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
    const resolution = await resolvePlanningIntent({ ...input, rotateAfter: current.featureCursor }, deps);
    if (!resolution.ok) return resolution.result;

    const { existingPages, scope, preparedRun, planningDecisions } = resolution;
    await verifyCheckout();
    initialize(
      input.cwd,
      existingPages,
      scope,
      preparedRun,
      planningDecisions,
      resolution.preparationMs,
    );

    if (resolution.start !== "no-gaps" && "brief" in preparedRun) {
      patchState(input.cwd, { featureCursor: preparedRun.brief.features?.nextAfter });
    }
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
        isScoutPlan(preparedRun) &&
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
  input: { cwd: string; wikiDir: string; pageCount?: number },
  deps: Pick<PlanningDeps, "buildCoverageGraph" | "listPages" | "loadDecisions"> = defaultDeps,
): Promise<PlanningQueueSummary> {
  const pageCount = input.pageCount ?? (await deps.listPages(input.wikiDir)).length;
  if (pageCount === 0) return emptyQueueSummary();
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
  if (state.preparedRun.kind === "feature") return fail("conflict", "Edit this Feature proposal in review.");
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

/* ------------------------------------------------------------------------ */
/* Injected seam — background runners + agent resolution                     */
/* ------------------------------------------------------------------------ */

export type PlanningLifecycleDeps = {
  resolveAgent: typeof resolveAgentImpl;
  runBatch: (opts: StartBatchOptions) => Promise<void>;
  retryOnePage: (opts: Parameters<typeof retryOnePage>[0]) => Promise<void>;
  /** Live Coverage computation (COD-69) — injected so ops test with a stub report. */
  buildCoverage: (target: WikiTarget) => Promise<CoverageReport>;
  /** Live Coverage + graph inputs (COD-94) — for planning-slice construction. */
  buildCoverageGraph: (target: WikiTarget) => Promise<CoverageGraph>;
  runScoutAhead?: typeof runScoutAhead;
  /** The Categorization operation (COD-173) — injected for the Summary retry. */
  runCategorization: typeof runCategorization;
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

type Approval = {
  cwd: string;
  wikiDir: string;
  agentId: string;
  model?: string;
  effort?: string;
  pageIds: string[];
  reviewRevision: string;
  authority: CallerAuthority;
};

function reviewConflict(cwd: string, expected: string): PlanningResult | null {
  if (getState(cwd).phase !== "review" || !expected || expected !== reviewRevision(cwd)) {
    return fail("conflict", "These drafts changed. Review the updated proposals before continuing. No Pages were queued.");
  }
  return null;
}

function checkApproval(input: Approval): PlanningResult | null {
  const conflict = reviewConflict(input.cwd, input.reviewRevision);
  if (conflict) return conflict;
  const drafts = getState(input.cwd).draftPages;
  const ids = new Set(drafts.map(page => page.id));
  if (!input.pageIds.length || ids.size !== drafts.length || new Set(input.pageIds).size !== input.pageIds.length ||
      input.pageIds.some(id => !ids.has(id))) {
    return fail("bad-request", "Select each Page once from the reviewed draft. No Pages were queued.");
  }
  return null;
}

/**
 * Accept the chosen subset of draft pages, seed the batch queue, move to
 * `batching`, and kick off the bounded-concurrency runner. Valid from `review`.
 */
async function approveOutline(
  input: Approval,
  deps: PlanningLifecycleDeps = defaultLifecycleDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir, agentId, pageIds } = input;
  // One telemetry sink and one capacity pool for the whole approval: generation,
  // and the scout-ahead lane that runs beside it, share both (COD-172).
  const telemetry = createProjectAgentTelemetry({ projectPath: cwd });
  const resolved = await deps.resolveAgent({
    agentId,
    model: input.model,
    effort: input.effort,
    policy: { capacityKey: cwd, onCall: telemetry.onCall },
  });
  if (!resolved.ok) return agentError(resolved);

  const reviewing = getState(cwd);
  if (reviewing.scope?.kind === "feature") {
    const read = await readFeaturePlan(wikiDir, reviewing.scope.featureId);
    if (!read || read.plan.token !== reviewing.scope.token || (read.plan.blocked && !read.plan.canRename)) return changedFeature();
    for (const page of reviewing.draftPages) {
      const collision = read.titleConflict(page.title);
      if (collision) return fail("conflict", collision);
    }
  }
  // No await between this comparison and the synchronous queue transition.
  await verifyCheckout();
  const conflict = checkApproval(input);
  if (conflict) return conflict;
  const state = getState(cwd);

  const wanted = new Set(pageIds);
  // COD-71: for an Area plan, seed each page with the Area overview's id as its
  // forest parent so it generates as a child of the Area.
  const parent = state.scope?.kind === "area" ? state.scope.parentId ?? undefined : undefined;
  const seeded: BatchPageState[] = state.draftPages
    .filter((p) => wanted.has(p.id))
    .map((p) => {
      const planningBrief =
        isScoutPlan(state.preparedRun)
          ? state.preparedRun.slices.find((slice) =>
              p.evidence?.sourceSliceIds.includes(slice.id),
            )?.planningBrief ?? state.preparedRun.brief.text
          : state.preparedRun?.kind === "discovery" || state.preparedRun?.kind === "feature"
            ? state.preparedRun.brief.text
            : undefined;
      const selectedFeature = state.preparedRun?.kind === "feature"
        ? state.preparedRun.brief.features?.features[0] : undefined;
      return {
        id: p.id,
        title: p.title,
        type: p.type,
        topic: p.topic,
        purpose: p.purpose,
        candidate_references: p.candidate_references,
        area_files: p.area_files,
        evidence: p.evidence,
        ...(p.features && p.features.length > 0 ? { features: p.features } : {}),
        ...(selectedFeature ? { stateCharts: selectedFeature.chartsToWrite } : {}),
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
    runAgent: {
      id: resolved.agent.id,
      model: resolved.agent.model,
      effort: resolved.agent.effort,
    },
  });
  recordPlanningThroughput(cwd, { kind: "approved-pages", count: seeded.length });
  newAbortController(cwd);
  transitionPhase(cwd, "batching");

  const generation = deps.runBatch({
    projectPath: cwd,
    agent: resolved.agent,
    cwd,
    wikiDir,
    authority: input.authority,
    telemetry,
  });
  void generation.catch((err) => {
      console.error("[planning-ops] batch runner crashed:", err);
      setError(cwd, err instanceof Error ? err.message : String(err));
    });
  const prepared = state.preparedRun;
  if (
    deps.runScoutAhead &&
    isScoutPlan(prepared) &&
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
      console.error("[planning-ops] scout-ahead failed (non-fatal):", error);
    });
  }

  return ok(cwd);
}

/**
 * Re-run one failed batch page in place. Valid from `summary` (the usual case
 * after a partial failure) or `batching`.
 */
export async function retryOutlinePage(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    pageId: string;
    /** Who the retried Page's writes act for. */
    authority: CallerAuthority;
  },
  deps: PlanningLifecycleDeps = defaultLifecycleDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir, agentId, pageId } = input;
  const resolved = await deps.resolveAgent({
    agentId,
    model: input.model,
    effort: input.effort,
    policy: {
      capacityKey: cwd,
      onCall: createProjectAgentTelemetry({ projectPath: cwd }).onCall,
    },
  });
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

  // Ensure the project has a *live* AbortController for the retry, without
  // minting a new run: a single-page retry is work inside this run, and
  // `newAbortController` renews — it aborts the token it replaces and bumps the
  // run identity.
  //
  // Both are wrong here. During `batching` the outgoing token is the exact one
  // `runBatch` captured and threads into every in-flight `generatePage`, so
  // aborting it would SIGTERM the whole queue — the opposite of "retry just
  // this one" — and the same holds for a second retry launched while the first
  // is still generating. In `summary` the token can already be spent (a cancel
  // during batching aborts it), and there `renew`'s identity bump is the
  // damage: the scout-ahead lane launched at approval outlives the
  // foreground batch by design, and a bumped `runId` supersedes it — its
  // invocations stop being metered (`ownedBy`) and its backlog write lands
  // against a run identity that no longer exists.
  //
  // `reviveAbortController` is the narrow move that covers all three: replace
  // the token only when it is spent, keep the identity, abort nothing.
  reviveAbortController(cwd);
  // A retry may run under a different picked model than the original batch.
  patchState(cwd, {
    runAgent: {
      id: resolved.agent.id,
      model: resolved.agent.model,
      effort: resolved.agent.effort,
    },
  });

  void deps
    .retryOnePage({
      projectPath: cwd,
      pageId,
      agent: resolved.agent,
      cwd,
      wikiDir,
      authority: input.authority,
    })
    .catch((err) => {
      console.error(`[planning-ops] retry of "${pageId}" crashed:`, err);
      patchBatchPage(cwd, pageId, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        finishedAt: new Date().toISOString(),
      });
    });

  return ok(cwd);
}

/**
 * Re-run the Category pass for a finished batch whose pass failed.
 *
 * The failure this exists for is a provider that was busy for the four minutes
 * the rollup needed — the Pages are on disk and correct, only their shelving is
 * missing, and the fix is to ask again. Valid only from `summary`: the run is
 * terminal and stays terminal, so this deliberately does **not** transition
 * back into `categorizing` (that would make a finished run live again, against
 * the phase table's one-way exits) and instead runs to completion inside the
 * request, the same way the wiki-level Categorize control does.
 *
 * `runCategorization` is the whole operation, not just the rollup — the git
 * precondition and the role stamping are as load-bearing on a retry as they are
 * on the first pass.
 */
export async function retryOutlineCategorization(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    signal?: AbortSignal;
    /** Who the Category writes act for, named by the transport. */
    authority: CallerAuthority;
  },
  deps: PlanningLifecycleDeps = defaultLifecycleDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir } = input;
  const state = getState(cwd);
  if (state.phase !== "summary") {
    return fail("conflict", `Cannot organize Categories in phase "${state.phase}".`);
  }
  const telemetry = createProjectAgentTelemetry({ projectPath: cwd });
  const resolved = await deps.resolveAgent({
    agentId: input.agentId,
    model: input.model,
    effort: input.effort,
    policy: { capacityKey: cwd, onCall: telemetry.onCall },
  });
  if (!resolved.ok) return agentError(resolved);

  const failed = (message: string): PlanningResult => {
    patchState(cwd, { categoryError: message });
    return fail("conflict", message);
  };

  let run;
  try {
    run = await deps.runCategorization({
      cwd,
      wikiDir,
      agent: resolved.agent,
      authority: input.authority,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  const outcome = categorizationOutcome(run);
  if (!outcome.ok) return failed(outcome.error);

  // Landed. Clear the notice, and point "Back to wiki" at a new shelf when the
  // pass minted one — the same landing rule the first pass applies.
  patchState(cwd, {
    categoryError: undefined,
    ...(outcome.landing ? { doneRedirectSlug: outcome.landing } : {}),
  });
  await persistPlanningThroughput({ projectPath: cwd, wikiDir, context: "categorize-retry" });
  return ok(cwd);
}

/**
 * Hard cancel for the in-flight run. Behaviour depends on phase:
 * surveying/outlining abort → error; review discards the draft → idle; batching
 * or categorizing aborts in-flight work → summary. From summary/error it clears
 * the finished run → idle so the Plan page can start again. Idle is a no-op.
 * Never fails.
 */
function cancelOutline(input: { cwd: string }): PlanningResult {
  const { cwd } = input;
  cancelScoutAhead(cwd);
  const state = getState(cwd);

  switch (state.phase) {
    case "surveying":
    case "outlining": {
      getAbortController(cwd)?.abort();
      setCancelled(cwd);
      return ok(cwd);
    }
    case "review": {
      // No background work; just discard the draft.
      resetState(cwd);
      return ok(cwd);
    }
    case "batching":
    case "categorizing": {
      getAbortController(cwd)?.abort();
      for (const p of getState(cwd).batch) {
        if (p.status === "queued" || p.status === "running") {
          patchBatchPage(cwd, p.id, cancelledBatchPage());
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
export function editOutline(input: { cwd: string; action: EditAction; reviewRevision: string }): PlanningResult {
  const { cwd, action } = input;
  const conflict = reviewConflict(cwd, input.reviewRevision);
  if (conflict) return conflict;

  if (getState(cwd).scope?.kind === "feature" && (action.op === "add" || action.op === "delete")) {
    return fail("conflict", "This review is for one Feature. Discard it to plan other Pages.");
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


export async function approveOutlineWithBacklog(
  request: Approval,
  deps: PlanningLifecycleDeps = defaultLifecycleDeps,
): Promise<PlanningResult> {
  const input = { ...request, pageIds: [...request.pageIds] };
  const conflict = checkApproval(input);
  if (conflict) return conflict;
  const state = getState(input.cwd);
  if (
    state.phase === "review" &&
    isScoutPlan(state.preparedRun)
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
      console.error("[planning-ops] failed to recheck proposal backlog:", error);
      return fail("internal", "Could not refresh Planning evidence before generation.");
    }
  }
  const changed = checkApproval(input);
  if (changed) return changed;
  const result = await approveOutline(input, deps);
  if (result.ok) {
    try {
      await transitionProposals(input.wikiDir, input.pageIds, "approve");
    } catch (error) {
      console.error("[planning-ops] failed to mark proposal backlog approved:", error);
    }
  }
  return result;
}

/** Production cancel adapter that records a terminal cancellation before a
 * review reset can discard the ephemeral run state, and after any in-flight
 * phase has been stopped. */
export async function cancelOutlineWithThroughput(input: {
  cwd: string;
  wikiDir: string;
}): Promise<PlanningResult> {
  const phase = getState(input.cwd).phase;
  if (phase === "review") {
    await persistPlanningThroughput({
      projectPath: input.cwd,
      wikiDir: input.wikiDir,
      status: "cancelled",
      context: "planning-ops",
    });
  }
  const result = cancelOutline({ cwd: input.cwd });
  // Review was closed out above; a terminal run has nothing left to cancel.
  if (!isTerminal(phase) && phase !== "review") {
    await persistPlanningThroughput({
      projectPath: input.cwd,
      wikiDir: input.wikiDir,
      status: "cancelled",
      context: "planning-ops",
    });
  }
  return result;
}

type CoverageResultOp =
  | { ok: true; result: CoveragePlanResult }
  | { ok: false; error: PlanningError };

/**
 * The actual Coverage delta for a scoped run (COD-73). Recomputes live Coverage
 * and diffs it against the baseline frozen in the run's Planning Scope. Meant to
 * be called once the batch is terminal (the Summary view), and again after a
 * retry — it is a fresh read each time, never cached, so it always reflects the
 * pages currently on disk. 400 if the run wasn't launched from Coverage.
 */
export async function coveragePlanResult(
  input: { cwd: string; wikiDir: string },
  deps: PlanningLifecycleDeps = defaultLifecycleDeps,
): Promise<CoverageResultOp> {
  const coverageStartedAt = Date.now();
  const state = getState(input.cwd);
  const coverage = coverageFromScope(state.scope);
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
    recordPlanningThroughput(input.cwd, {
      kind: "coverage-recompute",
      durationMs: Date.now() - coverageStartedAt,
    });
    await persistPlanningThroughput({
      projectPath: input.cwd,
      wikiDir: input.wikiDir,
      context: "planning-ops",
    });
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

  recordPlanningThroughput(input.cwd, {
    kind: "coverage-recompute",
    durationMs: Date.now() - coverageStartedAt,
  });
  await persistPlanningThroughput({
    projectPath: input.cwd,
    wikiDir: input.wikiDir,
    context: "planning-ops",
  });
  return { ok: true, result: computeCoveragePlanResult(coverage, report) };
}

/* ------------------------------------------------------------------------ */
/* Planning decisions — declared beside their store, answered here           */
/* ------------------------------------------------------------------------ */

export {
  clearAllPlanningDecisions,
  hidePlanningProposal,
  PlanningDecisionActionSchema,
  restorePlanningDecision,
  type PlanningDecisionAction,
} from "./planning-decision-ops";

export type {
  PlanningErrorCode,
  PlanningResult,
} from "./planning-result";
