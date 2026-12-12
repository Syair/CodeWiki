/**
 * Per-project outline-pass state. One state machine per target codebase, held
 * in the shared process-global run store — there is one Node process per
 * CodeWiki install and at most one in-flight outline run per project.
 *
 * Interactive run state is ephemeral: closing the tab or restarting the server
 * drops everything that hasn't already been written to `.codewiki/`. We
 * considered persisting drafts to disk and explicitly rejected it: the draft
 * outline lives in server memory. Evidence-bearing proposals live apart, in a
 * separately versioned machine-local backlog, and are revalidated before
 * re-entry here.
 *
 * Two things here are server-only and never reach a client: `preparedRun` and
 * `runId`. {@link publicSnapshot} is the single seam that strips them — see its
 * docstring for why `Omit` alone cannot.
 */

import { createHash, randomUUID } from "node:crypto";
import { processGlobal } from "@/lib/util/process-global";
import type { PendingChart } from "@/lib/wiki/feature-map/brief";
import { appendBoundedStdout } from "@/lib/runs/bounded-stdout";
import type { PageSummary } from "@/lib/wiki/store/read";
import type { CandidateReference } from "@/lib/wiki/generation/generation-evidence";
import type { ProposedPage } from "./outline-schema";
import type { PageType } from "@/lib/wiki/page/schema";
import { canTransition, isTerminal, type OutlinePhase } from "./outline-phase";
import {
  createRunOwnership,
  type RunRetentionOptions,
} from "@/lib/runs/run-ownership";
import { RUN_HEARTBEAT_MS, type RunAgentRef } from "@/lib/runs/run-model";
import { CANCELLED_MESSAGE } from "@/lib/agents/cancellation";
import { emptyUsage, type TokenUsage } from "@/lib/agents/token-usage";
import type { PlanningSlice } from "./planning-slices";
import type { BatchRunId } from "./handoff-frontier";
import type { PlanningBrief } from "./planning-brief";
import type { RoutingMap } from "@/lib/wiki/store/routing-map";
import {
  emptyPlanningThroughput,
  finishPlanningThroughput,
  resumePlanningThroughput,
  summarizePlanningThroughput,
  transitionPlanningThroughput,
  type PlanningRunStatus,
  type PlanningRunSummary,
  type PlanningThroughput,
} from "./planning-throughput";
import {
  isScoutPlan,
  type ProposalEvidence,
  type PlanningDecision,
} from "./planning-contract";

/** Display-ready log budgets. Bounds are UTF-8 bytes, matching HTTP payloads. */
export const BATCH_STDOUT_PAGE_BYTES = 32 * 1024;
export const BATCH_STDOUT_RUN_BYTES = 256 * 1024;
export const CATEGORY_STDOUT_BYTES = 32 * 1024;
export const OUTLINE_STDOUT_BYTES = 64 * 1024;
/** Survey markdown shares the outline log's bounded-tail semantics. */
export const SURVEY_MARKDOWN_BYTES = 64 * 1024;
// The tail rule itself lives in `bounded-stdout` so `gen-run` truncates
// retained agent output exactly the way Planning does.

/** Deterministically cap a complete Survey value using the shared tail rule. */
function capSurveyMarkdown(value: string): string {
  return appendBoundedStdout("", value, SURVEY_MARKDOWN_BYTES);
}

function normalizeBatchStdout(batch: BatchPageState[]): void {
  const active = batch.filter((page) => page.stdout.length > 0).length;
  if (active === 0) return;
  const pageBudget = Math.min(
    BATCH_STDOUT_PAGE_BYTES,
    Math.floor(BATCH_STDOUT_RUN_BYTES / active),
  );
  for (const page of batch) {
    if (!page.stdout) continue;
    page.stdout = appendBoundedStdout(page.stdout, "", pageBudget);
  }
}

/**
 * A proposed page held in the draft. `id` is synthesised on creation and
 * stays stable through rename/edit so the UI can scroll-target it. `origin`
 * separates agent proposals from user-typed concepts (the latter still go
 * through per-page Generate; they just bypassed the Outline agent).
 */
export type DraftPage = {
  id: string;
  origin: "agent" | "user";
  title: string;
  type: PageType;
  purpose: string;
  topic: string;
  candidate_references: CandidateReference[];
  /** Bootstrap-only full Louvain community, independent of candidate truncation. */
  area_files?: string[];
  evidence?: ProposalEvidence;
  /** Ids of the Features this Page is proposed to document. */
  features?: string[];
};

/**
 * Snapshot of the Coverage scope a run was launched from (COD-69).
 * Present only when the run started via /api/outline/start-coverage. The target
 * files are *frozen at launch* — Coverage itself is live and moves under a
 * long-running batch, so a stable baseline is what lets COD-72 (estimated
 * impact) and COD-73 (actual delta) speak about the same target set the user
 * approved. The server derives every field from live Coverage; the client never
 * asserts a tier or a file classification.
 */
export type CoverageSnapshot = {
  /** Ranked gap file paths (Unmapped+Mapped), degree-desc, snapshotted at launch. */
  targetFiles: string[];
  /** Each target's tier at launch, so a delta can tell mapped→documented from unmapped→documented. */
  targetTiers: Record<string, "unmapped" | "mapped">;
  /** Wiki-wide tier totals at launch — the before-side of the COD-73 delta. */
  baseline: { files: number; documented: number; mapped: number; unmapped: number };
  /** How many top gaps were requested (after clamping). */
  limit: number;
  capturedAt: string;
};

/**
 * Batch-level analysis metadata for a coverage planning batch (COD-94, WI8).
 * Captured at launch from the mechanical slice build so the review surface can
 * report the breadth the batch actually considered — not just the per-gap
 * estimate. `targetAreas` maps each target file to its Area id, so the review can
 * count cross-Area Flows among the kept proposals.
 */
export type PlanningBatchInfo = {
  /** Slices selected and scouted this batch. */
  slicesAnalyzed: number;
  /** Distinct Areas the selected slices span. */
  areasAnalyzed: number;
  /** Total live gaps in the whole Gap list (the batch considered all of them). */
  gapsConsidered: number;
  /** target file path → its Area id (for cross-Area Flow detection at review). */
  targetAreas: Record<string, string>;
};

/** The name the Coverage-delta modules (`coverage-result`) use for a snapshot. */
export type CoverageScope = CoverageSnapshot;

export type PlanningScope =
  | { kind: "bootstrap"; feature?: { featureId: string; name: string; href: string } }
  | { kind: "feature"; featureId: string; name: string; href: string; token: string }
  | { kind: "discovery"; existingPageCount: number }
  | {
      kind: "batch";
      coverage: CoverageSnapshot;
      batch: PlanningBatchInfo;
      partitionDrift: boolean;
    }
  | {
      kind: "area";
      coverage: CoverageSnapshot;
      batch: PlanningBatchInfo;
      partitionDrift: boolean;
      parentId: string | null;
      overviewSlug: string;
      areaTitle: string;
    };

export type PreparedPlanningRun =
  | { kind: "bootstrap" }
  | { kind: "feature"; brief: PlanningBrief; map: RoutingMap }
  | { kind: "discovery"; brief: PlanningBrief; map: RoutingMap }
  | {
      kind: "batch" | "area";
      slices: PlanningSlice[];
      /** Next eligible slices reserved for speculative scouting during generation. */
      aheadSlices?: PlanningSlice[];
      pageBudget: number;
      brief: PlanningBrief;
      map: RoutingMap;
      /**
       * The Handoff-frontier run identity minted when this batch was prepared,
       * reused at completion so one batch is one observation (COD-168). An
       * Area-scoped plan carries one too: it prepares no flow lane,
       * but the Handoffs its scouts emit still fold in at the end. Absent only
       * for runs whose state predates COD-168.
       */
      frontierRunId?: BatchRunId;
    };

export type PlanningOutcome =
  | {
      kind: "no-gaps";
      files: number;
      documented: number;
      mapped: number;
      unmapped: number;
    }
  | {
      kind: "no-proposals";
      gapsConsidered: number;
      hiddenByDecisions: number;
    };

export function coverageFromScope(scope?: PlanningScope): CoverageSnapshot | undefined {
  return isScoutPlan(scope) ? scope.coverage : undefined;
}

export type BatchPageStatus = "queued" | "running" | "done" | "failed";

/**
 * One scout's progress in a coverage planning batch (COD-94). Rides
 * the `outlining` phase — the batch path builds slices, then scouts them in
 * bounded waves — so the machine gains no new phase; this sub-state carries the
 * per-slice progress, mirroring {@link BatchPageState}'s status shape.
 */
type ScoutState = {
  sliceId: string;
  kind: "area" | "boundary";
  /** Area titles the slice spans — one for an area slice, two for a boundary. */
  areaTitles: string[];
  status: BatchPageStatus;
  /** Candidate pages the scout returned (set on `done`). */
  candidates?: number;
  error?: string;
};

/**
 * Semantic work progress for a long-running planning pass. Counts are
 * intentionally optional because some stages (for example semantic merge)
 * cannot know their total work up front. `lastActivityAt` records meaningful
 * work (new output, a completed unit, or a stage update), while
 * `heartbeatAt` is refreshed independently by the runner's liveness timer.
 */
export type PlanningProgressStage =
  | "indexing"
  | "clustering"
  | "scouting"
  | "merging"
  | "proposing"
  | "validating"
  | "saving";

type PlanningProgress = {
  stage: PlanningProgressStage;
  completed?: number;
  total?: number;
  activeUnits?: string[];
  candidateCount?: number;
  stageStartedAt: string;
  lastActivityAt: string;
  heartbeatAt: string;
};

export type PlanningProgressPatch = Partial<
  Omit<PlanningProgress, "stage" | "stageStartedAt" | "lastActivityAt" | "heartbeatAt">
>;

export type BatchPageState = {
  id: string;
  title: string;
  type: PageType;
  topic: string;
  purpose?: string;
  candidate_references?: CandidateReference[];
  /** Bootstrap-only full Louvain community carried to generation/publication. */
  area_files?: string[];
  evidence?: ProposalEvidence;
  /** Ids of the Features this Page is written for; what a binding links it to once published. */
  features?: string[];
  /** State charts those Features wait for, asked of this Page under the ids CodeWiki chose. */
  stateCharts?: PendingChart[];
  /** The id CodeWiki stamped on the published Page. */
  pageId?: string;
  /** The revision of the Page as the publication left it. */
  revision?: string;
  /**
   * How binding the published Page to its Features went. Absent while the
   * row is not published, and on a row that names no Feature. `retry` holds
   * the ids of the recorded bindings a person can retry by themselves.
   */
  binding?: { state: "bound" } | { state: "failed"; message: string; retry: string[] };
  planningBrief?: string;
  status: BatchPageStatus;
  /** Display-ready latest Agent output; globally budgeted across the batch. */
  stdout: string;
  error?: string;
  /**
   * Set on a `failed` row the user's cancel stopped, so readers tell it from a
   * real failure without matching `error` text. Belongs to the status it was
   * written with: {@link patchBatchPage} drops it whenever the status changes.
   */
  cancelled?: true;
  errors?: string[];
  slug?: string;
  path?: string;
  url?: string;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  /**
   * Forest parent page id (COD-71). Set when generating an Area's detail pages
   * so they land as children of the Area overview; omitted for ordinary outline
   * pages, which auto-file by citation.
   */
  parent?: string;
};

export type OutlineState = {
  projectPath: string;
  /**
   * Identity of the run this state holds, monotonic per process. Background
   * runners address state by `projectPath` alone, so a superseded runner that
   * is still draining can land terminal bookkeeping on a *newer* run: `setError`
   * bypasses the transition table outright, and `surveying → summary` is a legal
   * edge while `summary → outlining` is not, so the new run wedges permanently.
   * A runner captures this at launch and compares it with {@link currentRunId}
   * before writing terminal state. Stamped fresh by {@link resetState} and
   * {@link newAbortController} — the two things that begin a run. Server-only;
   * redacted by {@link publicSnapshot}.
   */
  runId: number;
  phase: OutlinePhase;
  startedAt: string;
  updatedAt: string;

  /** Live semantic progress for the current planning run. */
  progress?: PlanningProgress;

  surveyMarkdown: string;
  surveyDone: boolean;

  /** Display-ready tail of the planning Agent stream; capped for polling. */
  outlineStdout: string;
  /** Display-ready tail of the post-generation Category Agent stream. */
  categoryStdout: string;
  outlineAttempt: number;
  outlineErrors: string[];

  existingPages: PageSummary[];

  draftPages: DraftPage[];

  batch: BatchPageState[];

  /**
   * What the batch expects the wiki to still be when it binds its Pages to
   * their Features: the Project id and the Feature map revision read when
   * the batch started, the revision moved on by each binding the run writes.
   */
  featureBinding?: { projectId: string | null; mapRevision: string };

  /**
   * Set when the run was launched from Coverage (COD-69) — including Area-scoped
   * plans (COD-71), whose targets are the Area's non-Documented files. Drives
   * the scope banner and is the baseline COD-72/COD-73 read. Absent for ordinary
   * whole-project outline runs.
   */
  scope?: PlanningScope;
  /** Server-only frozen input for scope-aware Re-propose; omitted from snapshots. */
  preparedRun?: PreparedPlanningRun;
  /** Checkout-local, as short-lived as the run store. Never sent to readers. */
  featureCursor?: string;
  /** Successful terminal result when Planning intentionally produced no draft. */
  outcome?: PlanningOutcome;
  /** Active personal decisions applied to this run and shown by the review UI. */
  planningDecisions: PlanningDecision[];
  /** Ephemeral proposal copies that let Restore act inline without persisting drafts. */
  hiddenDraftPages: Record<string, DraftPage>;

  /**
   * Per-slice scout progress for a coverage planning batch (COD-94). Present
   * during the `outlining` phase of a batch run and after; absent for ordinary
   * and Area plans. Drives the batch progress list.
   */
  scouts?: ScoutState[];

  /**
   * Estimated token spend for this run, split into the planning session
   * (survey / outline / scouts / merge) and the generation session (per-page
   * batch). Estimated from prompt + response text — the CLI is driven as plain
   * text with no real `usage` object (see `token-usage.ts`). Reset with the run.
   */
  tokenUsage: TokenUsage;
  /** Wall-clock/call/cache/retry measurements for the current Planning run. */
  throughput: PlanningThroughput;
  /** Terminal snapshot shown by Summary/Error and persisted machine-locally. */
  throughputSummary?: PlanningRunSummary;
  /**
   * The project's most recent *previous* runs, newest first, stamped when this
   * run closes out (`persistPlanningThroughput`). It rides the ordinary state
   * snapshot rather than a route of its own so the Summary can show "how did
   * the last few runs go" without a second fetch and without the ~1s state poll
   * re-reading `planning-run-history.json`.
   */
  runHistory?: PlanningRunSummary[];

  /**
   * The coding Agent + model driving the current planning or generation run.
   * Recorded whenever a CLI phase starts and replaced if approval/retry uses a
   * new global selection. `model` is null when the CLI runs its own default.
   * Persisted server-side so changing the header cannot rewrite run history.
   */
  runAgent?: RunAgentRef;

  doneRedirectSlug?: string;
  errorMessage?: string;
  /** Set with `errorMessage` by {@link setCancelled}: the error is the user's cancel. */
  cancelled?: true;
  /**
   * The phase the run was in when it failed. {@link setError} overwrites
   * `phase` with `error`, so without this the error view had to infer the phase
   * from whatever artefacts state still held — an inference that can only name
   * phases which leave artefacts, and so reported `batching` for every failure
   * in `categorizing`.
   */
  errorPhase?: OutlinePhase;
  /**
   * A Category reconciliation that failed after the batch had
   * already published its Pages. Deliberately *not* a run failure: an
   * unfiled Page "sits at root until the next pass files it —
   * never a broken state, just an un-shelved one", so the Summary reports this
   * and offers the pass again rather than hiding a finished batch behind an
   * error screen.
   */
  categoryError?: string;
};

/**
 * Serializable shape every `/api/outline/*` route returns: `OutlineState`
 * minus the two server-only fields. Producing one is {@link publicSnapshot}'s
 * job — this type states the contract, it cannot enforce it (see there).
 */
export type OutlineStateSnapshot = Omit<OutlineState, "preparedRun" | "runId" | "featureCursor"> & {
  featureOmissions?: { total: number; pending: number; unknowns: number };
  /** Opaque identity of the reviewed run and its complete ordered draft. */
  reviewRevision?: string;
};

// A process restart can reuse a numeric run id. All Next route bundles in
// this process share the same namespace, as they do the run store.
const reviewNamespace = processGlobal("planning.review-namespace", () => randomUUID());

export function reviewRevision(projectPath: string): string {
  const state = getState(projectPath);
  return createHash("sha256").update(JSON.stringify([
    reviewNamespace, projectPath, state.runId, state.scope, state.featureBinding, state.draftPages,
  ])).digest("hex");
}

/**
 * Terminal outline snapshots remain pollable for a grace period. Once the
 * grace period has elapsed, lazy cleanup removes snapshots older than the TTL
 * and then applies LRU capacity cleanup. A poll after eviction recreates the
 * project's ordinary idle state (with empty draft/output), so callers never
 * observe a stale terminal run as a new one.
 */
type OutlineStateRetentionOptions = RunRetentionOptions;

/**
 * Ownership — the process-global store, run identity, cancellation tokens, the
 * liveness timer, and terminal retention — is the shared Module (COD-201).
 * Planning brings only the two things that are its own: the phase machine in
 * `outline-phase`, and the fact that `review` is *not* terminal. Review is a
 * human-wait state; treating it as resting would let retention evict a draft
 * out from under the reviewer.
 *
 * A module-level Map would not be a singleton under route-level bundling —
 * /api/outline/start and /api/outline/state would get divergent copies, and
 * the UI would report "idle" while start refuses with a run nothing can see or
 * cancel. The shared Module anchors on `globalThis` for exactly that reason.
 */
const owner = createRunOwnership<OutlineState>({
  kind: "outline",
  // The one phase fact ownership is told. `review` is absent on purpose.
  isTerminal: (state) => isTerminal(state.phase),
  terminalAt: (state, now) => {
    const updatedAt = Date.parse(state.updatedAt);
    return Number.isFinite(updatedAt) ? updatedAt : now;
  },
});

function nowIso(): string {
  return owner.nowIso();
}

function freshState(projectPath: string): OutlineState {
  const now = nowIso();
  return {
    projectPath,
    // Overwritten with the owned identity the moment the state is installed.
    runId: 0,
    phase: "idle",
    startedAt: now,
    updatedAt: now,
    progress: undefined,
    surveyMarkdown: "",
    surveyDone: false,
    outlineStdout: "",
    categoryStdout: "",
    outlineAttempt: 0,
    outlineErrors: [],
    existingPages: [],
    draftPages: [],
    batch: [],
    planningDecisions: [],
    hiddenDraftPages: {},
    tokenUsage: emptyUsage(),
    throughput: emptyPlanningThroughput(now),
  };
}

/** Install a fresh state and adopt the identity ownership minted for it. */
function installFreshState(projectPath: string): OutlineState {
  const state = freshState(projectPath);
  const run = owner.install(projectPath, state);
  state.runId = run.runId;
  return state;
}

/** Override retention policy/clock for deterministic tests or an embedding host. */
export function configureOutlineStateRetention(
  options: OutlineStateRetentionOptions = {},
): void {
  owner.configureRetention(options);
}

/** Restore defaults after a test that configured the process-global store. */
export function resetOutlineStateRetention(): void {
  owner.resetRetention();
}

/** Test-only cleanup for the process-global outline store. */
export function clearOutlineStates(projectPath?: string): void {
  owner.clear(projectPath);
}

/**
 * The live, *server-side* state for a project — get-or-create. It carries the
 * server-only `preparedRun` and `runId`, so nothing that answers an HTTP request
 * may return this value: go through {@link publicSnapshot} instead.
 */
export function getState(projectPath: string): OutlineState {
  // `get` prunes, migrates hot-reloaded metadata, and refreshes LRU recency;
  // a project with nothing owned gets a fresh idle state installed here.
  return owner.get(projectPath)?.entry ?? installFreshState(projectPath);
}

/**
 * The one public projection of a project's state — every planning op's success
 * path and every route returns through this.
 *
 * `preparedRun` is server-only (a whole RoutingMap plus the ~32k-char Planning
 * Brief) and `runId` is internal run identity. {@link OutlineStateSnapshot}
 * declares both omitted, but TypeScript cannot enforce that on an
 * {@link OutlineState} *value*: a wider object is assignable to an `Omit` type,
 * so `getState(cwd)` type-checks everywhere a snapshot is expected and ships
 * both fields to the browser. The redaction therefore has to be an actual
 * runtime strip, and it lives here — once — rather than at each call site.
 */
export function publicSnapshot(projectPath: string): OutlineStateSnapshot {
  const { preparedRun, featureCursor, runId: _runId, ...snapshot } = getState(projectPath);
  void featureCursor;
  void _runId;
  const brief = preparedRun && "brief" in preparedRun ? preparedRun.brief?.features : undefined;
  return {
    ...snapshot,
    ...(brief && (brief.omitted || brief.omittedUnknowns) ? {
      featureOmissions: { total: brief.omitted, pending: brief.omittedPending, unknowns: brief.omittedUnknowns },
    } : {}),
    ...(snapshot.phase === "review" ? { reviewRevision: reviewRevision(projectPath) } : {}),
  };
}

/** Identity of the project's current run — see {@link OutlineState.runId}. */
export function currentRunId(projectPath: string): number {
  return getState(projectPath).runId;
}

/**
 * Replace the project's run wholesale: a fresh state, a fresh identity, and a
 * fresh cancellation token. Whatever was running under the old identity is
 * superseded and its writes are dropped by the identity gate.
 */
export function resetState(projectPath: string): OutlineState {
  owner.prune();
  // Start over clears the run, but the next explicit plan should have a
  // chance to see pending Features that did not fit in the previous brief.
  const cursor = owner.get(projectPath)?.entry.featureCursor;
  const next = installFreshState(projectPath);
  if (cursor) next.featureCursor = cursor;
  return next;
}

/**
 * Start a new semantic progress stage. Starting a stage is meaningful
 * activity, so all three timestamps are set together. Existing counters are
 * not carried across stages unless supplied explicitly by the caller.
 */
export function startPlanningProgress(
  projectPath: string,
  stage: PlanningProgressStage,
  patch: PlanningProgressPatch = {},
): PlanningProgress {
  const state = getState(projectPath);
  const now = nowIso();
  const progress: PlanningProgress = {
    stage,
    ...patch,
    stageStartedAt: now,
    lastActivityAt: now,
    heartbeatAt: now,
  };
  state.progress = progress;
  state.updatedAt = now;
  return progress;
}

/**
 * Record meaningful work without changing the current stage. Stage changes go
 * through {@link startPlanningProgress}, which prevents counters from leaking
 * from one semantic stage into the next.
 */
export function updatePlanningProgress(
  projectPath: string,
  patch: PlanningProgressPatch = {},
): PlanningProgress | undefined {
  const state = getState(projectPath);
  const current = state.progress;
  if (!current) return undefined;
  const now = nowIso();
  Object.assign(current, patch);
  current.lastActivityAt = now;
  // Meaningful activity is also evidence that the runner is alive.
  current.heartbeatAt = now;
  state.updatedAt = now;
  return current;
}

/** Refresh only the liveness timestamp; never changes lastActivityAt. */
export function heartbeatPlanningProgress(projectPath: string): boolean {
  const state = getState(projectPath);
  if (!state.progress) return false;
  state.progress.heartbeatAt = nowIso();
  state.updatedAt = state.progress.heartbeatAt;
  return true;
}

/**
 * Keep a run's heartbeat fresh while asynchronous planning work is in flight.
 * Identity gating and the unref'd timer are the shared ownership Module's
 * (COD-201): a superseded runner's timer cannot update the replacement run.
 * What Planning supplies is the tick — the liveness stamp on its own progress.
 */
export function startPlanningHeartbeat(
  projectPath: string,
  intervalMs = RUN_HEARTBEAT_MS,
): () => void {
  getState(projectPath);
  return owner.startHeartbeat(projectPath, intervalMs, () =>
    heartbeatPlanningProgress(projectPath),
  );
}

/**
 * Apply a shallow patch and bump updatedAt. The mutation is in-place so any
 * holder of the same state reference sees the update.
 */
export function patchState(
  projectPath: string,
  patch: Partial<OutlineState>,
): OutlineState {
  const s = getState(projectPath);
  Object.assign(s, patch, { updatedAt: nowIso() });
  if (typeof patch.surveyMarkdown === "string") {
    s.surveyMarkdown = capSurveyMarkdown(patch.surveyMarkdown);
  }
  if (patch.batch) normalizeBatchStdout(s.batch);
  if (patch.phase !== undefined) owner.refreshTerminal(projectPath);
  return s;
}

export function patchDraftPage(
  projectPath: string,
  pageId: string,
  patch: Partial<DraftPage>,
): boolean {
  const s = getState(projectPath);
  const idx = s.draftPages.findIndex((p) => p.id === pageId);
  if (idx === -1) return false;
  s.draftPages[idx] = { ...s.draftPages[idx], ...patch };
  s.updatedAt = nowIso();
  return true;
}

export function removeDraftPage(projectPath: string, pageId: string): boolean {
  const s = getState(projectPath);
  const before = s.draftPages.length;
  s.draftPages = s.draftPages.filter((p) => p.id !== pageId);
  if (s.draftPages.length === before) return false;
  s.updatedAt = nowIso();
  return true;
}

export function addDraftPage(
  projectPath: string,
  page: Omit<DraftPage, "id">,
): DraftPage {
  const s = getState(projectPath);
  const id = `dp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const draft: DraftPage = { id, ...page };
  s.draftPages.push(draft);
  s.updatedAt = nowIso();
  return draft;
}

export function patchBatchPage(
  projectPath: string,
  pageId: string,
  patch: Partial<BatchPageState>,
): boolean {
  const s = getState(projectPath);
  const idx = s.batch.findIndex((p) => p.id === pageId);
  if (idx === -1) return false;
  const next = { ...s.batch[idx], ...patch };
  if (patch.status !== undefined && patch.cancelled === undefined) delete next.cancelled;
  s.batch[idx] = next;
  if (patch.stdout !== undefined) normalizeBatchStdout(s.batch);
  s.updatedAt = nowIso();
  return true;
}

export function patchScout(
  projectPath: string,
  sliceId: string,
  patch: Partial<ScoutState>,
): boolean {
  const s = getState(projectPath);
  if (!s.scouts) return false;
  const idx = s.scouts.findIndex((sc) => sc.sliceId === sliceId);
  if (idx === -1) return false;
  s.scouts[idx] = { ...s.scouts[idx], ...patch };
  s.updatedAt = nowIso();
  return true;
}

export function appendBatchStdout(
  projectPath: string,
  pageId: string,
  chunk: string,
): boolean {
  const s = getState(projectPath);
  const idx = s.batch.findIndex((p) => p.id === pageId);
  if (idx === -1) return false;
  const activeBefore = s.batch.filter((page) => page.stdout.length > 0).length;
  const targetWasEmpty = s.batch[idx].stdout.length === 0;
  const activeAfter = activeBefore + (targetWasEmpty && chunk.length > 0 ? 1 : 0);
  const pageBudget = Math.min(
    BATCH_STDOUT_PAGE_BYTES,
    Math.floor(BATCH_STDOUT_RUN_BYTES / Math.max(1, activeAfter)),
  );
  s.batch[idx] = {
    ...s.batch[idx],
    stdout: appendBoundedStdout(s.batch[idx].stdout, chunk, pageBudget),
  };
  // A newly-active page reduces every sibling's fair share. This O(batch)
  // rebalance happens once per page, not once per streamed chunk.
  if (activeAfter > activeBefore) normalizeBatchStdout(s.batch);
  s.updatedAt = nowIso();
  return true;
}

/** Append the planning/outline stream without allowing one run to dominate polling. */
export function appendOutlineStdout(
  projectPath: string,
  chunk: string,
): string {
  const state = getState(projectPath);
  state.outlineStdout = appendBoundedStdout(
    state.outlineStdout,
    chunk,
    OUTLINE_STDOUT_BYTES,
  );
  state.updatedAt = nowIso();
  return state.outlineStdout;
}

/** Append Category-reconciliation output as bounded, pollable liveness. */
export function appendCategoryStdout(
  projectPath: string,
  chunk: string,
): string {
  const state = getState(projectPath);
  state.categoryStdout = appendBoundedStdout(
    state.categoryStdout ?? "",
    chunk,
    CATEGORY_STDOUT_BYTES,
  );
  state.updatedAt = nowIso();
  return state.categoryStdout;
}

/** Append a streamed Survey chunk without allowing one response to dominate polling. */
export function appendSurveyMarkdown(
  projectPath: string,
  chunk: string,
): string {
  const state = getState(projectPath);
  state.surveyMarkdown = appendBoundedStdout(
    state.surveyMarkdown,
    chunk,
    SURVEY_MARKDOWN_BYTES,
  );
  state.updatedAt = nowIso();
  return state.surveyMarkdown;
}

/**
 * Apply a phase transition iff it is legal per the transition table
 * (`outline-phase.ts`), so a stale client can't push the state into a
 * contradictory shape. Returns whether the move was applied. Failures route
 * through `setError`, which bypasses this guard (`error` is the universal
 * escape hatch).
 */
export function transitionPhase(
  projectPath: string,
  to: OutlinePhase,
): boolean {
  const s = getState(projectPath);
  if (!canTransition(s.phase, to)) return false;
  const now = nowIso();
  transitionPlanningThroughput(s.throughput, to, now);
  s.phase = to;
  s.updatedAt = now;
  owner.refreshTerminal(projectPath);
  return true;
}

/** The per-row patch for a batch Page the user's cancel stopped. */
export function cancelledBatchPage(): Partial<BatchPageState> {
  return {
    status: "failed",
    error: "Cancelled by user",
    cancelled: true,
    finishedAt: nowIso(),
  };
}

/** {@link setError} for a run the user cancelled, marked so it reads as one. */
export function setCancelled(projectPath: string): OutlineState {
  const s = setError(projectPath, CANCELLED_MESSAGE);
  s.cancelled = true;
  return s;
}

export function setError(projectPath: string, message: string): OutlineState {
  const s = getState(projectPath);
  const now = nowIso();
  transitionPlanningThroughput(s.throughput, "error", now);
  // Keep the phase that failed. A second `setError` on an already-failed run
  // must not overwrite it with "error" — the first one named the real phase.
  const errorPhase = s.phase === "error" ? s.errorPhase : s.phase;
  Object.assign(s, {
    phase: "error",
    errorMessage: message,
    cancelled: undefined,
    ...(errorPhase ? { errorPhase } : {}),
    updatedAt: now,
  });
  owner.refreshTerminal(projectPath);
  return s;
}

export function resumePlanningRun(projectPath: string): void {
  const state = getState(projectPath);
  resumePlanningThroughput(state.throughput, state.phase, nowIso());
  state.throughputSummary = undefined;
  state.updatedAt = nowIso();
}

export function terminalPlanningThroughput(
  projectPath: string,
  status: Exclude<PlanningRunStatus, "running">,
  now = nowIso(),
): PlanningRunSummary {
  const state = getState(projectPath);
  const summary = summarizePlanningThroughput({
    throughput: state.throughput,
    tokenUsage: state.tokenUsage,
    pages: state.batch,
    status,
    // Recorded on the state when a CLI phase started; the history list names
    // the Agent a run used, and the global selection may have moved since.
    agent: state.runAgent,
    now,
  });
  finishPlanningThroughput(state.throughput, summary);
  state.throughputSummary = summary;
  state.updatedAt = now;
  return summary;
}

/* ------------------------------------------------------------------------ */
/* Abort control — not serialised into snapshots. Cancellation is signal-    */
/* only (COD-42): aborting the controller SIGTERMs in-flight agent          */
/* children through collectAgentOutput, so no separate child registry.       */
/* ------------------------------------------------------------------------ */

/**
 * Mint the run's cancellation token, aborting the one it replaces. A fresh
 * controller *is* a fresh run — start, approve, re-propose and a retry over a
 * dead controller all mint one — so this also stamps a new
 * {@link OutlineState.runId}: whatever was running under the old controller has
 * been superseded and must stop writing terminal state.
 */
export function newAbortController(projectPath: string): AbortController {
  const state = getState(projectPath);
  // `renew` stops the heartbeat, aborts the outgoing token, mints the next
  // identity, and clears terminal metadata before the caller's phase
  // transition — so lazy cleanup cannot evict this state in the hand-off
  // between those two synchronous calls.
  const run = owner.renew(projectPath)!;
  state.runId = run.runId;
  return run.controller;
}

/**
 * A usable cancellation token for work resuming *inside* the current run — a
 * single-page retry, not a new run. Replaces the token only if it is already
 * spent, and never mints a new `runId`.
 *
 * `newAbortController` is the wrong tool for a retry: it renews, which aborts
 * the outgoing token and bumps the run identity. Both are load-bearing for a
 * *replacement* run and both are damage inside a live one — the abort SIGTERMs
 * whatever still holds the token, and the identity bump silently supersedes
 * every writer gated on `stillOurs()`/`ownedBy(runId)`, including the
 * speculative scout-ahead lane launched at approval.
 */
export function reviveAbortController(projectPath: string): AbortController {
  getState(projectPath);
  return owner.retoken(projectPath)!.controller;
}

export function getAbortController(
  projectPath: string,
): AbortController | undefined {
  return owner.peek(projectPath)?.controller;
}


/* ------------------------------------------------------------------------ */
/* Helpers used by the UI / API routes                                       */
/* ------------------------------------------------------------------------ */

function nextDraftId(prefix = "dp"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Convert a ProposedPage from the Outline agent into a DraftPage held in
 * state. Synthesises a stable id.
 */
export function draftFromProposed(
  p: ProposedPage & { area_files?: string[]; evidence?: ProposalEvidence },
): DraftPage {
  return {
    id: nextDraftId(),
    origin: "agent",
    title: p.title,
    type: p.type,
    purpose: p.purpose,
    topic: p.topic,
    candidate_references: p.candidate_references,
    ...(p.area_files ? { area_files: p.area_files } : {}),
    ...(p.evidence ? { evidence: p.evidence } : {}),
    ...(p.features && p.features.length > 0 ? { features: [...new Set(p.features)] } : {}),
  };
}
