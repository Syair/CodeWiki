/**
 * Per-project outline-pass state. One state machine per target codebase,
 * stored in a module-level Map and treated as a singleton — there is one
 * Node process per CodeWiki install and at most one in-flight outline run per
 * project. See ADR-0011.
 * ADR-0035 supersedes the older persistence note below: interactive run state
 * remains ephemeral, while evidence-bearing proposals live in a separately
 * versioned machine-local backlog and are revalidated before re-entry here.
 *
 * State is ephemeral. There is no disk persistence — closing the tab or
 * restarting the server drops everything that hasn't already been written to
 * `.codewiki/`. We considered persisting drafts to disk and explicitly
 * rejected it (see ADR-0011 §"Draft outline lives in server memory").
 *
 * Two things here are server-only and never reach a client: `preparedRun` and
 * `runId`. {@link publicSnapshot} is the single seam that strips them — see its
 * docstring for why `Omit` alone cannot.
 */

import { appendBoundedStdout } from "./bounded-stdout";
import type { PageSummary } from "./read";
import type { ProposedPage, CandidateReference } from "./outline-schema";
import type { PageType } from "./schema";
import { canTransition, isTerminal, type OutlinePhase } from "./outline-phase";
import {
  createRunOwnership,
  DEFAULT_MAX_TERMINAL_RUNS,
  DEFAULT_RETENTION_GRACE_MS,
  DEFAULT_RETENTION_TTL_MS,
  type OwnedRun,
  type RunOwnershipSeed,
  type RunRetentionOptions,
} from "./run-ownership";
import { emptyUsage, type TokenUsage } from "./token-usage";
import type { PlanningSlice } from "./planning-slices";
import type { BatchRunId } from "./handoff-frontier";
import type { PlanningBrief } from "./planning-brief";
import type { RoutingMap } from "./routing-map";
import type { ProposalEvidence } from "./proposal-evidence";
import type { PlanningDecision } from "./planning-decisions";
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

export type { OutlinePhase };

/** Display-ready log budgets. Bounds are UTF-8 bytes, matching HTTP payloads. */
export const BATCH_STDOUT_PAGE_BYTES = 32 * 1024;
export const BATCH_STDOUT_RUN_BYTES = 256 * 1024;
export const CATEGORY_STDOUT_BYTES = 32 * 1024;
export const OUTLINE_STDOUT_BYTES = 64 * 1024;
/** Survey markdown shares the outline log's bounded-tail semantics. */
export const SURVEY_MARKDOWN_BYTES = 64 * 1024;
// The tail rule itself lives in `bounded-stdout` so `gen-run` truncates
// retained agent output exactly the way Planning does. Re-exported because
// callers have always reached for the marker through this module.
export { STDOUT_TRUNCATION_MARKER } from "./bounded-stdout";

/** Deterministically cap a complete Survey value using the shared tail rule. */
export function capSurveyMarkdown(value: string): string {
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
};

/**
 * Snapshot of the Coverage scope a run was launched from (COD-69, ADR-0029).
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

/** @deprecated Compatibility aliases while legacy start adapters are removed. */
export type CoverageScope = CoverageSnapshot;
/** @deprecated Compatibility alias while legacy start adapters are removed. */
export type PlanBatchInfo = PlanningBatchInfo;

export type PlanningIntent =
  | { kind: "default" }
  | { kind: "coverage" }
  | { kind: "area"; slug: string }
  | { kind: "discovery" };

export type PlanningScope =
  | { kind: "bootstrap" }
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
       * reused at completion so one batch is one observation (COD-168). Absent
       * for an Area-scoped plan, which deliberately runs no flow lane
       * (ADR-0046), and for runs whose state predates COD-168.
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
  return scope?.kind === "batch" || scope?.kind === "area" ? scope.coverage : undefined;
}

export function areaFromScope(
  scope?: PlanningScope,
): Extract<PlanningScope, { kind: "area" }> | undefined {
  return scope?.kind === "area" ? scope : undefined;
}

export type BatchPageStatus = "queued" | "running" | "done" | "failed";

/**
 * One scout's progress in a coverage planning batch (COD-94, ADR-0031). Rides
 * the `outlining` phase — the batch path builds slices, then scouts them in
 * bounded waves — so the machine gains no new phase; this sub-state carries the
 * per-slice progress, mirroring {@link BatchPageState}'s status shape.
 */
export type ScoutState = {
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

export type PlanningProgress = {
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
  planningBrief?: string;
  status: BatchPageStatus;
  /** Display-ready latest Agent output; globally budgeted across the batch. */
  stdout: string;
  error?: string;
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

/**
 * Set when a run is an Area-scoped plan (COD-71, ADR-0022). Carries the Area
 * overview's immutable page id so approved detail pages generate as its
 * children, plus its slug/title for the proposal pass and the scope banner.
 */
export type AreaPlanScope = {
  /** The Area overview's forest id — the parent for generated detail pages. */
  parentId: string | null;
  /** The overview slug — the proposal pass re-reads it for the Area's files. */
  overviewSlug: string;
  areaTitle: string;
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
   * Set when the run was launched from Coverage (COD-69) — including Area-scoped
   * plans (COD-71), whose targets are the Area's non-Documented files. Drives
   * the scope banner and is the baseline COD-72/COD-73 read. Absent for ordinary
   * whole-project outline runs.
   */
  scope?: PlanningScope;
  /** Server-only frozen input for scope-aware Re-propose; omitted from snapshots. */
  preparedRun?: PreparedPlanningRun;
  /** Successful terminal result when Planning intentionally produced no draft. */
  outcome?: PlanningOutcome;
  /** Active personal decisions applied to this run and shown by the review UI. */
  planningDecisions: PlanningDecision[];
  /** Ephemeral proposal copies that let Restore act inline without persisting drafts. */
  hiddenDraftPages: Record<string, DraftPage>;
  /** @deprecated Legacy adapters only; new callers use `scope`. */
  coverageScope?: CoverageSnapshot;
  /** @deprecated Legacy adapters only; new callers use the tagged area scope. */
  areaPlan?: AreaPlanScope;

  /**
   * Set for an Area-scoped plan (COD-71). Present alongside `coverageScope`;
   * carries the parent id so approved pages become children of the Area.
   */

  /**
   * Per-slice scout progress for a coverage planning batch (COD-94). Present
   * during the `outlining` phase of a batch run and after; absent for ordinary
   * and Area plans. Drives the batch progress list.
   */
  scouts?: ScoutState[];
  /** @deprecated Legacy adapters only; new callers use `scope.batch`. */
  planBatchInfo?: PlanningBatchInfo;

  /**
   * Batch-level analysis breadth for a coverage planning batch (COD-94, WI8).
   * Present alongside `coverageScope` for a batch run; drives the review's
   * "gaps considered / slices / Areas / cross-Area Flows" summary.
   */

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
   * The coding Agent + model driving the current planning or generation run.
   * Recorded whenever a CLI phase starts and replaced if approval/retry uses a
   * new global selection. `model` is null when the CLI runs its own default.
   * Persisted server-side so changing the header cannot rewrite run history.
   */
  runAgent?: { id: string; model: string | null; effort: string | null };
  /** @deprecated Legacy batch completion reads `scope.kind === "bootstrap"`. */
  areaBootstrap?: boolean;

  /**
   * Set when this run is a Round-1 Area bootstrap (ADR-0022) whose approved
   * Area overviews should be categorized (ADR-0032) once the batch has written
   * them to disk. Read at batch completion to trigger the Category rollup;
   * absent for ordinary outline, Area-plan, and coverage-batch runs.
   */

  doneRedirectSlug?: string;
  errorMessage?: string;
  /**
   * The phase the run was in when it failed. {@link setError} overwrites
   * `phase` with `error`, so without this the error view had to infer the phase
   * from whatever artefacts state still held — an inference that can only name
   * phases which leave artefacts, and so reported `batching` for every failure
   * in `categorizing`.
   */
  errorPhase?: OutlinePhase;
  /**
   * A Category reconciliation (ADR-0032) that failed after the batch had
   * already published its Pages. Deliberately *not* a run failure: ADR-0032
   * settles that an unfiled Page "sits at root until the next pass files it —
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
export type OutlineStateSnapshot = Omit<OutlineState, "preparedRun" | "runId">;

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

/**
 * Terminal outline snapshots remain pollable for this grace period. Once the
 * grace period has elapsed, lazy cleanup removes snapshots older than the TTL
 * and then applies LRU capacity cleanup. A poll after eviction recreates the
 * project's ordinary idle state (with empty draft/output), so callers never
 * observe a stale terminal run as a new one.
 */
export const OUTLINE_STATE_RETENTION_GRACE_MS = DEFAULT_RETENTION_GRACE_MS;
export const OUTLINE_STATE_RETENTION_TTL_MS = DEFAULT_RETENTION_TTL_MS;
export const OUTLINE_STATE_MAX_TERMINAL_RUNS = DEFAULT_MAX_TERMINAL_RUNS;

export type OutlineStateRetentionOptions = RunRetentionOptions;

type LegacyOutlineStore = {
  state: Map<string, OutlineState>;
  aborts: Map<string, AbortController>;
  heartbeats: Map<
    string,
    { timer: ReturnType<typeof setInterval>; runId: number }
  >;
  nextRunId?: number;
  terminalMeta?: Map<
    string,
    { terminalAt: number; lastAccessOrder: number }
  >;
  nextAccessOrder?: number;
  retention?: RunRetentionOptions;
};

/** Adopt the Planning singleton used before ownership moved into COD-201. */
function adoptLegacyOutlineStore():
  | RunOwnershipSeed<OutlineState>
  | undefined {
  const legacyGlobal = globalThis as unknown as {
    __codewikiOutlineStore?: LegacyOutlineStore;
  };
  const legacy = legacyGlobal.__codewikiOutlineStore;
  if (!legacy || !(legacy.state instanceof Map)) return undefined;

  let nextRunId =
    typeof legacy.nextRunId === "number" && Number.isSafeInteger(legacy.nextRunId)
      ? Math.max(1, legacy.nextRunId + 1)
      : 1;
  const runs = new Map<string, OwnedRun<OutlineState>>();
  for (const [projectPath, state] of legacy.state) {
    const runId =
      typeof state.runId === "number" &&
      Number.isSafeInteger(state.runId) &&
      state.runId >= 1
        ? state.runId
        : nextRunId++;
    nextRunId = Math.max(nextRunId, runId + 1);
    const heartbeat = legacy.heartbeats?.get(projectPath);
    const terminal = legacy.terminalMeta?.get(projectPath);
    runs.set(projectPath, {
      runId,
      entry: state,
      controller: legacy.aborts?.get(projectPath) ?? new AbortController(),
      ...(heartbeat?.runId === runId ? { heartbeat: heartbeat.timer } : {}),
      terminalAt: terminal?.terminalAt,
      lastAccessOrder: terminal?.lastAccessOrder,
    });
  }
  return {
    runs,
    nextRunId,
    nextAccessOrder: legacy.nextAccessOrder,
    retention: legacy.retention,
  };
}

const owner = createRunOwnership<OutlineState>({
  kind: "outline",
  // The one phase fact ownership is told. `review` is absent on purpose.
  isTerminal: (state) => isTerminal(state.phase),
  terminalAt: (state, now) => {
    const updatedAt = Date.parse(state.updatedAt);
    return Number.isFinite(updatedAt) ? updatedAt : now;
  },
  adoptLegacy: adoptLegacyOutlineStore,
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
  const { preparedRun: _preparedRun, runId: _runId, ...snapshot } = getState(projectPath);
  void _preparedRun;
  void _runId;
  return snapshot;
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
  return installFreshState(projectPath);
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

/** Stop the project's heartbeat timer, if one is active. */
export function stopPlanningHeartbeat(projectPath: string): void {
  owner.stopHeartbeat(projectPath);
}

/**
 * Keep a run's heartbeat fresh while asynchronous planning work is in flight.
 * Identity gating and the unref'd timer are the shared ownership Module's
 * (COD-201): a superseded runner's timer cannot update the replacement run.
 * What Planning supplies is the tick — the liveness stamp on its own progress.
 */
export function startPlanningHeartbeat(
  projectPath: string,
  intervalMs = 5_000,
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
  s.batch[idx] = { ...s.batch[idx], ...patch };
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
    now,
  });
  finishPlanningThroughput(state.throughput, summary);
  state.throughputSummary = summary;
  state.updatedAt = now;
  return summary;
}

/* ------------------------------------------------------------------------ */
/* Abort control — not serialised into snapshots. Cancellation is signal-    */
/* only (ADR-0006/COD-42): aborting the controller SIGTERMs in-flight agent  */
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
 * every writer gated on `stillOurs()`/`ownedBy(runId)`, including the ADR-0036
 * speculative lane launched at approval.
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

export function batchTerminalCount(state: OutlineState): {
  done: number;
  failed: number;
  running: number;
  queued: number;
  total: number;
} {
  return {
    total: state.batch.length,
    done: state.batch.filter((p) => p.status === "done").length,
    failed: state.batch.filter((p) => p.status === "failed").length,
    running: state.batch.filter((p) => p.status === "running").length,
    queued: state.batch.filter((p) => p.status === "queued").length,
  };
}

export function nextDraftId(prefix = "dp"): string {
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
  };
}

export function proposedFromDraft(d: DraftPage): ProposedPage & { area_files?: string[] } {
  return {
    title: d.title,
    type: d.type,
    purpose: d.purpose,
    topic: d.topic,
    candidate_references: d.candidate_references,
    ...(d.area_files ? { area_files: d.area_files } : {}),
  };
}
