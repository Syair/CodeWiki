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

import type { PageSummary } from "./read";
import type { ProposedPage, CandidateReference } from "./outline-schema";
import type { PageType } from "./schema";
import { canTransition, isTerminal, type OutlinePhase } from "./outline-phase";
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
  recordApprovedPages,
  recordCoverageRecompute,
  recordGroupedGeneration,
  recordInvocation,
  recordPreparation,
  recordScoutCacheResult,
  recordSpeculativePlanning,
  recordValidationRetry,
  resumePlanningThroughput,
  summarizePlanningThroughput,
  transitionPlanningThroughput,
  type PlanningInvocationRecord,
  type PlanningRunStatus,
  type PlanningRunSummary,
  type PlanningThroughput,
} from "./planning-throughput";

export type { OutlinePhase };

/** Display-ready log budgets. Bounds are UTF-8 bytes, matching HTTP payloads. */
export const BATCH_STDOUT_PAGE_BYTES = 32 * 1024;
export const BATCH_STDOUT_RUN_BYTES = 256 * 1024;
export const OUTLINE_STDOUT_BYTES = 64 * 1024;
/** Survey markdown shares the outline log's bounded-tail semantics. */
export const SURVEY_MARKDOWN_BYTES = 64 * 1024;
export const STDOUT_TRUNCATION_MARKER = "[... earlier agent output truncated ...]\n";

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Keep a valid UTF-8 suffix without beginning in the middle of a code point. */
function utf8Tail(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return value;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

function appendBoundedStdout(
  current: string,
  chunk: string,
  maxBytes: number,
): string {
  if (maxBytes <= 0) return "";
  const wasTruncated = current.startsWith(STDOUT_TRUNCATION_MARKER);
  const tail = wasTruncated
    ? current.slice(STDOUT_TRUNCATION_MARKER.length)
    : current;
  const combined = tail + chunk;
  if (!wasTruncated && utf8Bytes(combined) <= maxBytes) return combined;

  const shortMarker = "[truncated]\n";
  const marker =
    utf8Bytes(STDOUT_TRUNCATION_MARKER) <= maxBytes
      ? STDOUT_TRUNCATION_MARKER
      : utf8Bytes(shortMarker) <= maxBytes
        ? shortMarker
        : utf8Tail(shortMarker, maxBytes);
  const tailBudget = Math.max(0, maxBytes - utf8Bytes(marker));
  return marker + utf8Tail(combined, tailBudget);
}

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
  runAgent?: { id: string; model: string | null; effort: string | null; campaignId?: string };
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
};

/**
 * Serializable shape every `/api/outline/*` route returns: `OutlineState`
 * minus the two server-only fields. Producing one is {@link publicSnapshot}'s
 * job — this type states the contract, it cannot enforce it (see there).
 */
export type OutlineStateSnapshot = Omit<OutlineState, "preparedRun" | "runId">;

/**
 * The store must be a true per-process singleton. Module-level Maps are NOT:
 * the Next.js dev server (and route-level bundling generally) can
 * instantiate this module once per route bundle, giving /api/outline/start
 * and /api/outline/state divergent copies — the UI then reports "idle"
 * while start refuses with "a run is already in flight" that nothing can
 * see or cancel. Anchoring on globalThis guarantees one store per process,
 * surviving hot reloads.
 */
type OutlineStore = {
  state: Map<string, OutlineState>;
  aborts: Map<string, AbortController>;
  /** Run-scoped liveness timers. Timers are always unref'd and identity-gated. */
  heartbeats: Map<string, { timer: ReturnType<typeof setInterval>; runId: number }>;
  /**
   * Source of {@link OutlineState.runId}. Optional so a store left behind by an
   * older instance of this module across a dev hot reload still mints usable
   * ids instead of `NaN` (which would compare unequal to itself and silently
   * mute every runner).
   */
  nextRunId?: number;
  /** Terminal-only retention metadata; optional for hot-reload migration. */
  terminalMeta?: Map<string, { terminalAt: number; lastAccessOrder: number }>;
  nextAccessOrder?: number;
  retention?: OutlineStateRetention;
};

const globalStore = globalThis as unknown as {
  __codewikiOutlineStore?: OutlineStore;
};

const store: OutlineStore = (globalStore.__codewikiOutlineStore ??= {
  state: new Map(),
  aborts: new Map(),
  heartbeats: new Map(),
  nextRunId: 1,
});
// A dev hot-reload can leave a store created by an older module version. Keep
// every map and policy optional at runtime so adding retention does not strand
// a live process (or make a route bundle see a different singleton).
if (!(store.state instanceof Map)) store.state = new Map();
if (!(store.aborts instanceof Map)) store.aborts = new Map();
if (!(store.heartbeats instanceof Map)) store.heartbeats = new Map();

/**
 * Terminal outline snapshots remain pollable for this grace period. Once the
 * grace period has elapsed, lazy cleanup removes snapshots older than the TTL
 * and then applies LRU capacity cleanup. A poll after eviction recreates the
 * project's ordinary idle state (with empty draft/output), so callers never
 * observe a stale terminal run as a new one.
 */
export const OUTLINE_STATE_RETENTION_GRACE_MS = 5 * 60_000;
export const OUTLINE_STATE_RETENTION_TTL_MS = 30 * 60_000;
export const OUTLINE_STATE_MAX_TERMINAL_RUNS = 128;

export type OutlineStateRetentionOptions = {
  /** Minimum time a terminal snapshot is retained regardless of capacity. */
  graceMs?: number;
  /** Maximum age of a terminal snapshot before lazy cleanup. */
  ttlMs?: number;
  /** Soft cap; snapshots younger than grace may temporarily exceed it. */
  maxTerminalRuns?: number;
  /** Injectable wall clock, primarily for deterministic tests. */
  now?: () => number;
};

type OutlineStateRetention = {
  graceMs: number;
  ttlMs: number;
  maxTerminalRuns: number;
  now: () => number;
};

const defaultRetention: OutlineStateRetention = {
  graceMs: OUTLINE_STATE_RETENTION_GRACE_MS,
  ttlMs: OUTLINE_STATE_RETENTION_TTL_MS,
  maxTerminalRuns: OUTLINE_STATE_MAX_TERMINAL_RUNS,
  now: () => Date.now(),
};
if (!(store.terminalMeta instanceof Map)) store.terminalMeta = new Map();
if (!Number.isFinite(store.nextAccessOrder)) store.nextAccessOrder = 1;

function normalizeRetention(
  options: Partial<OutlineStateRetention> = {},
): OutlineStateRetention {
  const graceMs = Number.isFinite(options.graceMs)
    ? Math.max(0, options.graceMs as number)
    : defaultRetention.graceMs;
  const ttlMs = Number.isFinite(options.ttlMs)
    ? Math.max(0, options.ttlMs as number)
    : defaultRetention.ttlMs;
  const maxTerminalRuns = Number.isFinite(options.maxTerminalRuns)
    ? Math.max(0, Math.floor(options.maxTerminalRuns as number))
    : defaultRetention.maxTerminalRuns;
  return {
    graceMs,
    ttlMs,
    maxTerminalRuns,
    now: typeof options.now === "function" ? options.now : defaultRetention.now,
  };
}

store.retention = normalizeRetention(store.retention);

const STATE = store.state;
const ABORTS = store.aborts;
const HEARTBEATS = store.heartbeats;

function retentionNow(): number {
  const clock = store.retention?.now;
  const now = typeof clock === "function" ? clock() : Date.now();
  return Number.isFinite(now) ? now : Date.now();
}

function nowIso(): string {
  return new Date(retentionNow()).toISOString();
}

function mintRunId(): number {
  const next = (store.nextRunId ?? 0) + 1;
  store.nextRunId = next;
  return next;
}

function freshState(projectPath: string): OutlineState {
  const now = nowIso();
  return {
    projectPath,
    runId: mintRunId(),
    phase: "idle",
    startedAt: now,
    updatedAt: now,
    progress: undefined,
    surveyMarkdown: "",
    surveyDone: false,
    outlineStdout: "",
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

function nextAccessOrder(): number {
  const next = (store.nextAccessOrder ?? 0) + 1;
  store.nextAccessOrder = next;
  return next;
}

function retentionPolicy(): OutlineStateRetention {
  // `retention` is optional because a hot-reloaded store may predate this
  // policy. The merge also tolerates a partially-written old policy.
  return normalizeRetention(store.retention);
}

function terminalAtFromState(state: OutlineState, fallback: number): number {
  const updatedAt = Date.parse(state.updatedAt);
  return Number.isFinite(updatedAt) ? updatedAt : fallback;
}

/**
 * Record that a state is terminal and therefore eligible for retention. The
 * terminal timestamp is immutable for a run; reads only advance the LRU
 * access order. Active phases never receive metadata.
 */
function markTerminal(
  projectPath: string,
  state: OutlineState,
  now = retentionNow(),
): void {
  if (!isTerminal(state.phase)) {
    store.terminalMeta?.delete(projectPath);
    return;
  }
  const metadata = store.terminalMeta ??= new Map();
  let terminal = metadata.get(projectPath);
  if (!terminal) {
    terminal = {
      terminalAt: now,
      lastAccessOrder: nextAccessOrder(),
    };
    metadata.set(projectPath, terminal);
  } else {
    terminal.lastAccessOrder = nextAccessOrder();
  }
}

function touchTerminal(projectPath: string, state: OutlineState): void {
  if (!isTerminal(state.phase)) {
    store.terminalMeta?.delete(projectPath);
    return;
  }
  const metadata = store.terminalMeta ??= new Map();
  let terminal = metadata.get(projectPath);
  if (!terminal) {
    const now = retentionNow();
    terminal = {
      terminalAt: terminalAtFromState(state, now),
      lastAccessOrder: nextAccessOrder(),
    };
    metadata.set(projectPath, terminal);
  } else {
    terminal.lastAccessOrder = nextAccessOrder();
  }
}

/**
 * Remove terminal states only after the grace window. This is intentionally
 * lazy: no process-wide timer is needed, and active runs are never evicted.
 */
function pruneOutlineStates(now = retentionNow()): void {
  const retention = retentionPolicy();
  const metadata = store.terminalMeta ??= new Map();
  const terminal: Array<[
    string,
    OutlineState,
    { terminalAt: number; lastAccessOrder: number },
  ]> = [];

  for (const [projectPath, state] of STATE) {
    if (!isTerminal(state.phase)) {
      // A stale metadata entry from a prior terminal run must not make an
      // active replacement eligible for cleanup.
      metadata.delete(projectPath);
      continue;
    }
    let entry = metadata.get(projectPath);
    if (!entry) {
      // Preserve useful age when a dev hot reload leaves only the state map.
      // Invalid timestamps are treated as fresh, erring toward visibility.
      entry = {
        terminalAt: terminalAtFromState(state, now),
        lastAccessOrder: nextAccessOrder(),
      };
      metadata.set(projectPath, entry);
    } else {
      if (!Number.isFinite(entry.terminalAt)) entry.terminalAt = now;
      if (!Number.isFinite(entry.lastAccessOrder)) {
        entry.lastAccessOrder = nextAccessOrder();
      }
    }
    terminal.push([projectPath, state, entry]);
  }

  // Drop metadata stranded by an older state map or a manually replaced
  // project. It is never a source of truth for retention by itself.
  for (const projectPath of metadata.keys()) {
    if (!STATE.has(projectPath)) metadata.delete(projectPath);
  }

  const evict = (projectPath: string, state: OutlineState): void => {
    // Identity-gate cleanup: a replacement run may have been installed while
    // a caller was inspecting the old terminal candidate.
    if (STATE.get(projectPath) !== state) return;
    const runId = state.runId;
    const heartbeat = HEARTBEATS.get(projectPath);
    if (heartbeat) {
      clearInterval(heartbeat.timer);
      if (HEARTBEATS.get(projectPath) === heartbeat) HEARTBEATS.delete(projectPath);
    }
    const controller = ABORTS.get(projectPath);
    if (controller && !controller.signal.aborted) controller.abort();
    // Aborting may synchronously start a replacement run from a listener.
    // Re-check both object and run identity before touching its resources.
    if (STATE.get(projectPath) !== state || state.runId !== runId) return;
    if (ABORTS.get(projectPath) === controller) ABORTS.delete(projectPath);
    STATE.delete(projectPath);
    metadata.delete(projectPath);
  };

  for (const [projectPath, state, entry] of terminal) {
    const age = now - entry.terminalAt;
    if (age >= retention.ttlMs && age >= retention.graceMs) {
      evict(projectPath, state);
    }
  }

  const remaining = terminal.filter(([projectPath]) => STATE.has(projectPath));
  if (remaining.length <= retention.maxTerminalRuns) return;

  // Capacity is a soft cap: a burst may exceed it until each terminal
  // snapshot has had its minimum grace window for polling.
  remaining
    .filter(([, , entry]) => now - entry.terminalAt >= retention.graceMs)
    .sort(([, , left], [, , right]) => left.lastAccessOrder - right.lastAccessOrder)
    .slice(0, Math.max(0, remaining.length - retention.maxTerminalRuns))
    .forEach(([projectPath, state]) => evict(projectPath, state));
}

/** Override retention policy/clock for deterministic tests or an embedding host. */
export function configureOutlineStateRetention(
  options: OutlineStateRetentionOptions = {},
): void {
  store.retention = {
    ...retentionPolicy(),
    ...options,
  };
  store.retention = normalizeRetention(store.retention);
  pruneOutlineStates();
}

/** Restore defaults after a test that configured the process-global store. */
export function resetOutlineStateRetention(): void {
  store.retention = { ...defaultRetention };
}

/** Test-only cleanup for the process-global outline store. */
export function clearOutlineStates(projectPath?: string): void {
  if (projectPath) {
    const state = STATE.get(projectPath);
    if (state) {
      const heartbeat = HEARTBEATS.get(projectPath);
      if (heartbeat) clearInterval(heartbeat.timer);
      const controller = ABORTS.get(projectPath);
      if (controller && !controller.signal.aborted) controller.abort();
    }
    HEARTBEATS.delete(projectPath);
    ABORTS.delete(projectPath);
    STATE.delete(projectPath);
    store.terminalMeta?.delete(projectPath);
    return;
  }
  for (const project of STATE.keys()) {
    const heartbeat = HEARTBEATS.get(project);
    if (heartbeat) clearInterval(heartbeat.timer);
    const controller = ABORTS.get(project);
    if (controller && !controller.signal.aborted) controller.abort();
  }
  STATE.clear();
  ABORTS.clear();
  HEARTBEATS.clear();
  store.terminalMeta?.clear();
}

/**
 * The live, *server-side* state for a project — get-or-create. It carries the
 * server-only `preparedRun` and `runId`, so nothing that answers an HTTP request
 * may return this value: go through {@link publicSnapshot} instead.
 */
export function getState(projectPath: string): OutlineState {
  pruneOutlineStates();
  let s = STATE.get(projectPath);
  if (!s) {
    s = freshState(projectPath);
    STATE.set(projectPath, s);
    markTerminal(projectPath, s);
  } else {
    touchTerminal(projectPath, s);
  }
  return s;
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

export function resetState(projectPath: string): OutlineState {
  pruneOutlineStates();
  stopPlanningHeartbeat(projectPath);
  const s = freshState(projectPath);
  store.terminalMeta?.delete(projectPath);
  STATE.set(projectPath, s);
  // Replacing a run starts a fresh terminal idle snapshot until the caller
  // moves it into an active phase.
  markTerminal(projectPath, s);
  return s;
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
  const active = HEARTBEATS.get(projectPath);
  if (!active) return;
  clearInterval(active.timer);
  HEARTBEATS.delete(projectPath);
}

/**
 * Keep a run's heartbeat fresh while asynchronous planning work is in flight.
 * The timer captures run identity, so a superseded runner cannot update the
 * replacement run. Node timers are unref'd where supported to avoid keeping
 * tests or a short-lived process alive.
 */
export function startPlanningHeartbeat(
  projectPath: string,
  intervalMs = 5_000,
): () => void {
  stopPlanningHeartbeat(projectPath);
  const runId = currentRunId(projectPath);
  const timer = setInterval(() => {
    const current = HEARTBEATS.get(projectPath);
    if (!current || current.runId !== runId || currentRunId(projectPath) !== runId) {
      if (current?.runId === runId) stopPlanningHeartbeat(projectPath);
      return;
    }
    heartbeatPlanningProgress(projectPath);
  }, intervalMs);
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  maybeUnref?.call(timer);
  HEARTBEATS.set(projectPath, { timer, runId });
  return () => {
    const current = HEARTBEATS.get(projectPath);
    if (current?.runId === runId) stopPlanningHeartbeat(projectPath);
  };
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
  if (patch.phase !== undefined) markTerminal(projectPath, s);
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
  markTerminal(projectPath, s, retentionNow());
  return true;
}

export function setError(projectPath: string, message: string): OutlineState {
  const s = getState(projectPath);
  const now = nowIso();
  transitionPlanningThroughput(s.throughput, "error", now);
  Object.assign(s, { phase: "error", errorMessage: message, updatedAt: now });
  markTerminal(projectPath, s, retentionNow());
  return s;
}

export function recordPlanningPreparation(projectPath: string, durationMs: number): void {
  const state = getState(projectPath);
  recordPreparation(state.throughput, durationMs);
  state.updatedAt = nowIso();
}

export function recordPlanningScoutCache(
  projectPath: string,
  result: "hit" | "miss",
): void {
  const state = getState(projectPath);
  recordScoutCacheResult(state.throughput, result);
  state.updatedAt = nowIso();
}

/** Append one attributed invocation (or avoided invocation) to the run's
 * bounded cost log (COD-106). */
export function recordPlanningInvocation(
  projectPath: string,
  record: PlanningInvocationRecord,
): void {
  const state = getState(projectPath);
  recordInvocation(state.throughput, record);
  state.updatedAt = nowIso();
}

export function recordPlanningValidationRetry(projectPath: string): void {
  const state = getState(projectPath);
  recordValidationRetry(state.throughput);
  state.updatedAt = nowIso();
}

export function recordPlanningApprovedPages(projectPath: string, count: number): void {
  const state = getState(projectPath);
  recordApprovedPages(state.throughput, count);
  state.updatedAt = nowIso();
}

export function recordPlanningGroupedGeneration(projectPath: string, pages: number): void {
  const state = getState(projectPath);
  recordGroupedGeneration(state.throughput, pages);
  state.updatedAt = nowIso();
}

export function recordPlanningSpeculation(
  projectPath: string,
  input: Parameters<typeof recordSpeculativePlanning>[1],
): void {
  const state = getState(projectPath);
  recordSpeculativePlanning(state.throughput, input);
  state.updatedAt = nowIso();
}

export function recordPlanningCoverageRecompute(projectPath: string, durationMs: number): void {
  const state = getState(projectPath);
  recordCoverageRecompute(state.throughput, durationMs);
  state.updatedAt = nowIso();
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
  stopPlanningHeartbeat(projectPath);
  const old = ABORTS.get(projectPath);
  if (old && !old.signal.aborted) old.abort();
  const controller = new AbortController();
  ABORTS.set(projectPath, controller);
  // Installing a controller denotes a replacement run. Clear terminal
  // metadata now, before the caller's phase transition, so lazy cleanup cannot
  // evict this state in the hand-off between those two synchronous calls.
  store.terminalMeta?.delete(projectPath);
  state.runId = mintRunId();
  return controller;
}

export function getAbortController(
  projectPath: string,
): AbortController | undefined {
  return ABORTS.get(projectPath);
}

export function clearAbortController(projectPath: string): void {
  ABORTS.delete(projectPath);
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
