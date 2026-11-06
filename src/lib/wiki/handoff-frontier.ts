/**
 * The cross-batch Handoff frontier (COD-109, ADR-0046): a small, restart-safe
 * evidence store that lets Planning close business workflows whose endpoints
 * are discovered in *different* batches. A frontier entry is one observed
 * workflow edge — a semantic Handoff a scout reported, or a mechanical
 * import-boundary edge a micro-slice retained (COD-107 `frontierEdges`) —
 * waiting for its counterpart.
 *
 * The frontier is operational planning state under the `.cache` boundary:
 * never wiki truth, never Coverage input, and a matched workflow still goes
 * through scouts, merge, and the mandatory Plan review gate (ADR-0038). It
 * stores typed normalized evidence only — keys, paths, fingerprints — never
 * prompts, completions, or source bodies.
 *
 * The module's interface is two operations — {@link prepareFrontierBatch} and
 * {@link completeFrontierBatch} — one per half of a Planning batch (COD-168,
 * ADR-0049). Each owns the order of its steps, which is where the lifecycle
 * actually lives; the steps themselves are internal, reachable for unit tests
 * only through {@link _frontierInternals}.
 *
 * Apart from those two operations and the persistence pair, everything here is
 * pure and deterministic: same frontier + same inputs → same result, which is
 * what makes restart recovery an ordinary read.
 */

import { readFile } from "node:fs/promises";
import { shortSha } from "@/lib/util/hash";
import { repoFileReader } from "@/lib/util/repo-file";
import type { ImportEdge } from "./code-graph/imports";
import { hashSliceFiles, MISSING as MISSING_SOURCE_HASH } from "./scout-cache";
import { type PlanningSlice } from "./planning-slices";
import {
  HANDOFF_DIRECTIONS,
  HANDOFF_KINDS,
  MAX_SLICE_AREAS,
  MAX_SLICE_EDGES,
  MAX_SLICE_TARGETS,
  type HandoffDirection,
  type HandoffKind,
} from "./planning-contract";
import { handoffFrontierPath } from "./layout";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { ensureWikiCacheDir } from "./wiki-dir-hygiene";
import type { ScoutResult } from "./scout-schema";

/* ------------------------------------------------------------------------ */
/* Bounds                                                                    */
/* ------------------------------------------------------------------------ */

/** Hard cap on stored entries; stale/exhausted entries are pruned first. */
export const MAX_FRONTIER_ENTRIES = 500;
/** Cited paths kept per entry (COD-107 bounds targets at 12 already). */
export const MAX_CITED_PATHS = 16;
/** An entry unmatched after this many observed planning runs is exhausted. */
export const MAX_UNMATCHED_OBSERVATIONS = 12;
/** Alias pairs offered to one bounded semantic comparison per run. */
export const MAX_ALIAS_PAIRS_PER_RUN = 8;
/** Flow-lane share of the scout budget (floor; at least 1 when work exists). */
export const FLOW_LANE_FRACTION = 0.25;

/* ------------------------------------------------------------------------ */
/* Types                                                                     */
/* ------------------------------------------------------------------------ */

/** A Handoff kind, or a mechanical import edge a slice bound cut off. */
export type FrontierKind = HandoffKind | "import";
export type FrontierDirection = HandoffDirection;
export type FrontierState =
  | "unmatched"
  | "matched"
  | "proposed"
  | "stale"
  | "exhausted";

export type FrontierEntry = {
  /** Content-derived id over (kind, key, direction, sourceSliceId). */
  id: string;
  kind: FrontierKind;
  /** Normalized endpoint key ({@link normalizeFrontierKey}). */
  key: string;
  direction: FrontierDirection;
  /** The micro-slice that observed this edge, and its Areas. */
  sourceSliceId: string;
  sourceAreaIds: string[];
  /** Bounded source paths backing the observation (slice seeds / edge ends). */
  citedPaths: string[];
  /** Content hash over the cited paths — the selective-staleness anchor. */
  evidenceFingerprint: string;
  /** Entry ids of evidence-backed potential counterparts (alias candidates). */
  counterpartCandidates: string[];
  state: FrontierState;
  /** Last planning run that observed/refreshed this entry. */
  lastObservedRun: string;
  /** Runs seen while unmatched — drives the `exhausted` transition. */
  observedRuns: number;
  /** Set when matched: the shared match-group key both sides carry. */
  matchGroup?: string;
};

export type HandoffFrontier = {
  version: 1;
  entries: FrontierEntry[];
  /** Flow-lane work that met the batch budget and paused — still eligible. */
  pendingFlowSliceIds: string[];
  updatedAt: string;
};

function emptyHandoffFrontier(now = new Date().toISOString()): HandoffFrontier {
  return { version: 1, entries: [], pendingFlowSliceIds: [], updatedAt: now };
}

/* ------------------------------------------------------------------------ */
/* Normalization and identity                                                */
/* ------------------------------------------------------------------------ */

/** Normalize an endpoint key: trim, collapse whitespace; HTTP verbs upper-cased
 * so `post /api/login` and `POST  /api/login` are the same exact endpoint. */
function normalizeFrontierKey(kind: FrontierKind, key: string): string {
  const collapsed = key.trim().replace(/\s+/g, " ");
  if (kind !== "http") return collapsed;
  const [verb, ...rest] = collapsed.split(" ");
  return /^[a-z]+$/i.test(verb) ? [verb.toUpperCase(), ...rest].join(" ") : collapsed;
}

/** Frontier ids are persisted across batches — the truncation is format. */
function sha(payload: string): string {
  return shortSha(payload);
}

function frontierEntryId(input: {
  kind: FrontierKind;
  key: string;
  direction: FrontierDirection;
  sourceSliceId: string;
}): string {
  return `frontier-entry:${sha(`${input.kind}|${input.key}|${input.direction}|${input.sourceSliceId}`)}`;
}

/** The stable match-group / boundary-slice key for one closed endpoint. */
function frontierMatchGroup(kind: FrontierKind, key: string): string {
  return `frontier:${kind}:${sha(key)}`;
}

/** Content fingerprint over cited paths — file hashes supplied by the caller
 * (missing files hash as a sentinel, so deletions change the fingerprint). */
function frontierFingerprint(
  citedPaths: readonly string[],
  hashOf: (path: string) => string,
): string {
  return sha(citedPaths.map((path) => `${path}=${hashOf(path)}`).join("\n"));
}

/* ------------------------------------------------------------------------ */
/* Observation: mechanical import seeding + semantic scout Handoffs          */
/* ------------------------------------------------------------------------ */

type ObserveInput = {
  frontier: HandoffFrontier;
  runId: string;
  hashOf: (path: string) => string;
};

function upsertEntry(
  frontier: HandoffFrontier,
  runId: string,
  entry: Omit<
    FrontierEntry,
    "id" | "state" | "lastObservedRun" | "observedRuns" | "counterpartCandidates"
  >,
): void {
  const id = frontierEntryId(entry);
  const existing = frontier.entries.find((e) => e.id === id);
  if (existing) {
    existing.lastObservedRun = runId;
    existing.citedPaths = entry.citedPaths;
    existing.sourceAreaIds = entry.sourceAreaIds;
    // Fresh observation of the same edge revives a stale entry; a matched or
    // proposed entry keeps its state (duplicate suppression).
    if (existing.state === "stale" || existing.state === "exhausted") {
      existing.state = "unmatched";
      existing.observedRuns = 0;
      existing.counterpartCandidates = [];
      delete existing.matchGroup;
    }
    existing.evidenceFingerprint = entry.evidenceFingerprint;
    return;
  }
  frontier.entries.push({
    ...entry,
    id,
    counterpartCandidates: [],
    state: "unmatched",
    lastObservedRun: runId,
    observedRuns: 0,
  });
}

/**
 * Seed exact import-boundary entries mechanically from the slices' retained
 * frontier edges (COD-107). An edge with exactly one endpoint among a slice's
 * seeds is recorded from that slice's perspective: `emit` when the workflow
 * leaves the slice (from-side seed), `consume` when it enters. The key is the
 * edge itself, so the counterpart slice observing the same edge later — even
 * batches later — matches exactly.
 */
function seedImportFrontier(
  input: ObserveInput & { slices: readonly PlanningSlice[] },
): void {
  for (const slice of input.slices) {
    const seedSet = new Set(slice.seedGaps);
    for (const edge of slice.frontierEdges ?? []) {
      const emitting = seedSet.has(edge.from);
      const citedPaths = [edge.from, edge.to].sort();
      upsertEntry(input.frontier, input.runId, {
        kind: "import",
        key: `${edge.from} -> ${edge.to}`,
        direction: emitting ? "emit" : "consume",
        sourceSliceId: slice.id,
        sourceAreaIds: [...slice.areaIds].sort(),
        citedPaths,
        evidenceFingerprint: frontierFingerprint(citedPaths, input.hashOf),
      });
    }
  }
}

/** Record the semantic Handoffs scoped scouts emitted this run. Cited paths
 * are the observing slice's seed gaps (bounded by COD-107). */
function recordScoutHandoffs(
  input: ObserveInput & {
    scouts: readonly ScoutResult[];
    slicesById: ReadonlyMap<string, PlanningSlice>;
  },
): void {
  for (const scout of input.scouts) {
    const slice = input.slicesById.get(scout.sliceId);
    for (const handoff of scout.handoffs) {
      const citedPaths = [...(slice?.seedGaps ?? [])].sort().slice(0, MAX_CITED_PATHS);
      upsertEntry(input.frontier, input.runId, {
        kind: handoff.kind,
        key: normalizeFrontierKey(handoff.kind, handoff.key),
        direction: handoff.direction,
        sourceSliceId: scout.sliceId,
        sourceAreaIds: [...scout.areaIds].sort(),
        citedPaths,
        evidenceFingerprint: frontierFingerprint(citedPaths, input.hashOf),
      });
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Matching                                                                  */
/* ------------------------------------------------------------------------ */

const matchable = (e: FrontierEntry) => e.state === "unmatched";

/**
 * Exact, mechanical matching: same kind and key, opposite directions,
 * different source slices. All entries of a closed key join one stable match
 * group (the later boundary slice), preserving every side's evidence.
 */
function matchExactFrontier(frontier: HandoffFrontier): void {
  const byKey = new Map<string, FrontierEntry[]>();
  for (const entry of frontier.entries) {
    if (!matchable(entry)) continue;
    const groupKey = `${entry.kind}|${entry.key}`;
    (byKey.get(groupKey) ?? byKey.set(groupKey, []).get(groupKey)!).push(entry);
  }
  for (const [, entries] of [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const emitters = entries.filter((e) => e.direction === "emit");
    const consumers = entries.filter((e) => e.direction === "consume");
    const slices = new Set(entries.map((e) => e.sourceSliceId));
    if (emitters.length === 0 || consumers.length === 0 || slices.size < 2) continue;
    const group = frontierMatchGroup(entries[0].kind, entries[0].key);
    for (const entry of entries) {
      entry.state = "matched";
      entry.matchGroup = group;
    }
  }
}

/** An evidence-backed alias pair: same kind, opposite directions, different
 * slices, *different* keys whose token sets overlap. Only these bounded pairs
 * may go to one semantic comparison — never a blind cross-product. */
export type AliasPair = { a: FrontierEntry; b: FrontierEntry };

function keyTokens(key: string): Set<string> {
  return new Set(
    key
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 2),
  );
}

function aliasCandidatePairs(frontier: HandoffFrontier): AliasPair[] {
  const open = frontier.entries.filter(matchable).sort((a, b) => a.id.localeCompare(b.id));
  const pairs: AliasPair[] = [];
  for (let i = 0; i < open.length; i++) {
    for (let j = i + 1; j < open.length; j++) {
      const a = open[i];
      const b = open[j];
      if (a.kind !== b.kind || a.kind === "import") continue;
      if (a.direction === b.direction) continue;
      if (a.sourceSliceId === b.sourceSliceId) continue;
      if (a.key === b.key) continue; // exact matches are mechanical
      const tokensA = keyTokens(a.key);
      const tokensB = keyTokens(b.key);
      const shared = [...tokensA].filter((token) => tokensB.has(token));
      const smaller = Math.min(tokensA.size, tokensB.size);
      if (smaller === 0 || shared.length / smaller < 0.5) continue;
      pairs.push({ a, b });
    }
  }
  return pairs.slice(0, MAX_ALIAS_PAIRS_PER_RUN);
}

/** Apply confirmed alias matches (from the bounded semantic comparison). Both
 * keys stay recorded; the pair joins one match group keyed by the smaller key
 * so the group id is stable regardless of confirmation order. */
function applyAliasMatches(
  frontier: HandoffFrontier,
  confirmed: readonly { aId: string; bId: string }[],
): void {
  const byId = new Map(frontier.entries.map((entry) => [entry.id, entry]));
  for (const { aId, bId } of confirmed) {
    const a = byId.get(aId);
    const b = byId.get(bId);
    if (!a || !b || !matchable(a) || !matchable(b)) continue;
    const [first] = [a.key, b.key].sort();
    const group = frontierMatchGroup(a.kind, first);
    for (const entry of [a, b]) {
      entry.state = "matched";
      entry.matchGroup = group;
      entry.counterpartCandidates = [...new Set([...entry.counterpartCandidates, aId, bId])]
        .filter((id) => id !== entry.id)
        .sort();
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Lifecycle: staleness, reconciliation, observation aging, pruning          */
/* ------------------------------------------------------------------------ */

/** A match is a group invariant, not an attribute one entry can keep alone.
 * When any member becomes stale or loses its source slice, every still-live
 * peer returns to `unmatched`; otherwise a singleton `matched` entry could
 * schedule a Flow backed by evidence that no longer exists. */
function dissolveMatchGroups(
  frontier: HandoffFrontier,
  groups: ReadonlySet<string>,
): void {
  if (groups.size === 0) return;
  for (const entry of frontier.entries) {
    if (!entry.matchGroup || !groups.has(entry.matchGroup)) continue;
    delete entry.matchGroup;
    entry.counterpartCandidates = [];
    if (entry.state === "matched" || entry.state === "proposed") {
      entry.state = "unmatched";
    }
  }
}

/** Selectively mark entries whose cited evidence changed or vanished. Only
 * entries whose own fingerprint mismatches are touched. */
function markStaleEvidence(
  frontier: HandoffFrontier,
  hashOf: (path: string) => string,
): void {
  const invalidGroups = new Set<string>();
  for (const entry of frontier.entries) {
    if (entry.state === "exhausted") continue;
    const current = frontierFingerprint(entry.citedPaths, hashOf);
    if (current !== entry.evidenceFingerprint) {
      if (entry.matchGroup) invalidGroups.add(entry.matchGroup);
      entry.state = "stale";
    }
  }
  dissolveMatchGroups(frontier, invalidGroups);
}

/**
 * Seed path → the current slice that owns it, first slice winning. Used both
 * to re-home a frontier entry whose source slice vanished and to find the
 * neighbor most likely to observe an unmatched import edge's far endpoint.
 */
function seedOwners(slices: readonly PlanningSlice[]): Map<string, PlanningSlice> {
  const ownerOf = new Map<string, PlanningSlice>();
  for (const slice of slices) {
    for (const seed of slice.seedGaps) {
      if (!ownerOf.has(seed)) ownerOf.set(seed, slice);
    }
  }
  return ownerOf;
}

/**
 * Area id → its title, recovered from the live slices (which the slice builder
 * already resolved against the Routing map). An id with no live slice keeps
 * its id as the label rather than inventing one — the same degradation the
 * mechanical slices apply to an Unmapped community.
 */
function areaTitlesFor(
  areaIds: readonly string[],
  slices: readonly PlanningSlice[],
): string[] {
  const titleOf = new Map<string, string>();
  for (const slice of slices) {
    slice.areaIds.forEach((areaId, index) => {
      const title = slice.areaTitles[index];
      if (title && !titleOf.has(areaId)) titleOf.set(areaId, title);
    });
  }
  return areaIds.map((areaId) => titleOf.get(areaId) ?? areaId);
}

/**
 * Reconcile source-slice and Area references against the current slice set
 * (Area refresh/split/merge safety). A vanished slice id remaps to the
 * current slice owning any cited path as a seed; with no owner the entry is
 * stale — never silently kept pointing at a slice that no longer exists.
 */
function reconcileFrontierSlices(
  frontier: HandoffFrontier,
  slices: readonly PlanningSlice[],
): void {
  const byId = new Map(slices.map((slice) => [slice.id, slice]));
  const ownerOf = seedOwners(slices);
  const invalidGroups = new Set<string>();
  for (const entry of frontier.entries) {
    const current = byId.get(entry.sourceSliceId);
    if (current) {
      entry.sourceAreaIds = [...current.areaIds].sort();
      continue;
    }
    const owner = entry.citedPaths.map((path) => ownerOf.get(path)).find(Boolean);
    if (owner) {
      entry.sourceSliceId = owner.id;
      entry.sourceAreaIds = [...owner.areaIds].sort();
    } else if (
      entry.state === "unmatched" ||
      entry.state === "matched" ||
      entry.state === "proposed"
    ) {
      if (entry.matchGroup) invalidGroups.add(entry.matchGroup);
      entry.state = "stale";
    }
  }
  dissolveMatchGroups(frontier, invalidGroups);
}

/** Age unmatched entries at the start of a run; long-unmatched ones become
 * exhausted (still stored, prunable, revivable by a fresh observation). */
function ageFrontier(frontier: HandoffFrontier): void {
  for (const entry of frontier.entries) {
    if (entry.state !== "unmatched") continue;
    entry.observedRuns += 1;
    if (entry.observedRuns > MAX_UNMATCHED_OBSERVATIONS) entry.state = "exhausted";
  }
}

/** Bound the store: drop exhausted, then stale, then oldest-observed entries
 * beyond the cap — active matched/proposed evidence survives longest. */
function pruneFrontier(frontier: HandoffFrontier): void {
  if (frontier.entries.length <= MAX_FRONTIER_ENTRIES) return;
  const weight: Record<FrontierState, number> = {
    exhausted: 0,
    stale: 1,
    unmatched: 2,
    matched: 3,
    proposed: 3,
  };
  frontier.entries = [...frontier.entries]
    .sort(
      (a, b) =>
        weight[b.state] - weight[a.state] ||
        b.lastObservedRun.localeCompare(a.lastObservedRun) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, MAX_FRONTIER_ENTRIES);
}

/* ------------------------------------------------------------------------ */
/* Flow lane                                                                 */
/* ------------------------------------------------------------------------ */

export type FlowLanePlan = {
  /** Boundary slices to schedule this batch (stable ids, at most budget). */
  flowSlices: PlanningSlice[];
  /** Flow work that met the budget and pauses, still eligible next run. */
  pendingFlowSliceIds: string[];
};

/**
 * Build the flow lane: one stable boundary slice per matched-but-unproposed
 * group (to close the workflow through scouts → merge → review), plus the
 * current slices owning counterpart paths of unmatched import entries (the
 * neighbor most likely to observe the matching side).
 *
 * Scheduling does NOT transition entries to `proposed` — that happens only
 * when the run that scouted the boundary slice completes (see
 * `updateFrontierAfterScouts`), so a cancelled run leaves the workflow
 * eligible instead of silently swallowed. Ids are stable, so re-scheduling
 * after a dead run reuses the same boundary slice (duplicate suppression).
 * Budget overflow is recorded as pending, never treated as failure.
 */
function planFlowLane(input: {
  frontier: HandoffFrontier;
  slices: readonly PlanningSlice[];
  edges: readonly ImportEdge[];
  liveGaps: ReadonlySet<string>;
  budget: number;
}): FlowLanePlan {
  const candidates: PlanningSlice[] = [];

  /* Matched groups → one stable boundary slice each. */
  const groups = new Map<string, FrontierEntry[]>();
  for (const entry of input.frontier.entries) {
    if (entry.state !== "matched" || !entry.matchGroup) continue;
    (groups.get(entry.matchGroup) ?? groups.set(entry.matchGroup, []).get(entry.matchGroup)!).push(
      entry,
    );
  }
  for (const groupKey of [...groups.keys()].sort()) {
    const entries = groups.get(groupKey)!;
    const emitters = entries.filter((entry) => entry.direction === "emit");
    const consumers = entries.filter((entry) => entry.direction === "consume");
    if (
      emitters.length === 0 ||
      consumers.length === 0 ||
      new Set(entries.map((entry) => entry.sourceSliceId)).size < 2
    ) {
      dissolveMatchGroups(input.frontier, new Set([groupKey]));
      continue;
    }
    const seeds = [
      ...new Set(entries.flatMap((entry) => entry.citedPaths)),
    ]
      .filter((path) => input.liveGaps.has(path))
      .sort()
      .slice(0, MAX_SLICE_TARGETS);
    if (seeds.length === 0) {
      // Every endpoint is already Documented — nothing left for Coverage to
      // gain; the workflow can still be joined by ordinary merge Handoffs.
      for (const entry of entries) entry.state = "exhausted";
      continue;
    }
    const areaIds = [...new Set(entries.flatMap((entry) => entry.sourceAreaIds))]
      .sort()
      .slice(0, MAX_SLICE_AREAS);
    const seedSet = new Set(seeds);
    candidates.push({
      id: groupKey,
      kind: "boundary",
      seedGaps: seeds,
      contextFiles: [],
      edges: input.edges
        .filter((edge) => seedSet.has(edge.from) && seedSet.has(edge.to))
        .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
        .slice(0, MAX_SLICE_EDGES),
      areaIds,
      // Titles, not ids: this slice is serialized into a scout prompt, and an
      // Area id tells the Agent nothing. A group whose Areas all vanished
      // keeps a generic label so the Flow lane still reads as one crossing.
      areaTitles: areaIds.length
        ? areaTitlesFor(areaIds, input.slices)
        : ["Cross-Area Flow"],
      nearbyPages: [],
      priority: {
        uniqueGaps: seeds.length,
        degree: 0,
        areaCount: Math.max(areaIds.length, 1),
      },
    });
  }

  /* Unmatched import entries → the current slice owning the far endpoint. */
  const ownerOf = seedOwners(input.slices);
  const neighborIds = new Set<string>();
  for (const entry of [...input.frontier.entries].sort((a, b) => a.id.localeCompare(b.id))) {
    if (entry.state !== "unmatched" || entry.kind !== "import") continue;
    for (const path of entry.citedPaths) {
      const owner = ownerOf.get(path);
      if (owner && owner.id !== entry.sourceSliceId) neighborIds.add(owner.id);
    }
  }
  for (const slice of input.slices) {
    if (neighborIds.has(slice.id)) candidates.push(slice);
  }

  const scheduled = candidates.slice(0, Math.max(0, input.budget));
  const scheduledIds = new Set(scheduled.map((slice) => slice.id));
  return {
    flowSlices: scheduled,
    pendingFlowSliceIds: candidates
      .filter((slice) => !scheduledIds.has(slice.id))
      .map((slice) => slice.id),
  };
}

/** Transition a completed run's scheduled frontier boundary slices to
 * `proposed`. Called only after scouts + merge finished (never on a cancelled
 * run), so duplicate suppression cannot swallow an unreviewed workflow. */
function markProposedGroups(
  frontier: HandoffFrontier,
  scheduledSliceIds: readonly string[],
): void {
  const groups = new Set(scheduledSliceIds.filter((id) => id.startsWith("frontier:")));
  for (const entry of frontier.entries) {
    if (entry.state === "matched" && entry.matchGroup && groups.has(entry.matchGroup)) {
      entry.state = "proposed";
    }
  }
}

/** The flow-lane budget for a batch: a bounded fraction of the scout budget,
 * at least 1 when flow work exists — neither lane can starve the other. */
function flowLaneBudget(scoutBudget: number, hasFlowWork: boolean): number {
  if (!hasFlowWork || scoutBudget <= 1) return 0;
  return Math.max(1, Math.floor(scoutBudget * FLOW_LANE_FRACTION));
}

/* ------------------------------------------------------------------------ */
/* Persistence — machine-local operational state, never wiki truth           */
/* ------------------------------------------------------------------------ */

const FRONTIER_KINDS: ReadonlySet<string> = new Set<FrontierKind>([...HANDOFF_KINDS, "import"]);
const FRONTIER_DIRECTIONS: ReadonlySet<string> = new Set<FrontierDirection>(HANDOFF_DIRECTIONS);
const FRONTIER_STATES: ReadonlySet<string> = new Set<FrontierState>([
  "unmatched",
  "matched",
  "proposed",
  "stale",
  "exhausted",
]);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Structural check for one persisted entry, field for field against
 * {@link FrontierEntry}. Every step above dereferences these fields without
 * guards (`entry.citedPaths.map`, `weight[entry.state]`, …), so an entry that
 * fails here would otherwise throw deep inside a batch and be swallowed by the
 * operation's fail-open catch — disabling the frontier on every later batch
 * while the file kept the damage. Validation belongs at the read boundary.
 */
function isFrontierEntry(value: unknown): value is FrontierEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<keyof FrontierEntry, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.kind === "string" &&
    FRONTIER_KINDS.has(entry.kind) &&
    typeof entry.key === "string" &&
    typeof entry.direction === "string" &&
    FRONTIER_DIRECTIONS.has(entry.direction) &&
    typeof entry.sourceSliceId === "string" &&
    isStringArray(entry.sourceAreaIds) &&
    isStringArray(entry.citedPaths) &&
    typeof entry.evidenceFingerprint === "string" &&
    isStringArray(entry.counterpartCandidates) &&
    typeof entry.state === "string" &&
    FRONTIER_STATES.has(entry.state) &&
    typeof entry.lastObservedRun === "string" &&
    typeof entry.observedRuns === "number" &&
    Number.isFinite(entry.observedRuns) &&
    (entry.matchGroup === undefined || typeof entry.matchGroup === "string")
  );
}

function isFrontier(value: unknown): value is { version: 1; entries: unknown[] } & Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const frontier = value as Partial<HandoffFrontier>;
  return frontier.version === 1 && Array.isArray(frontier.entries);
}

/**
 * Read the persisted frontier; corrupt or missing state is an empty frontier
 * (fail-open to re-discovery, never to a crash — ADR-0046).
 *
 * Damage is handled at two grains. An unreadable or unparseable file, or one
 * that is not a frontier at all, degrades to an empty frontier. A file that
 * *is* a frontier but carries malformed entries keeps every valid entry and
 * drops the rest — and, because a read that silently tolerated them would
 * leave the damage on disk to be re-tolerated (or re-thrown) on every later
 * batch, the cleaned frontier is written back once, so the corruption cannot
 * persist. The write-back is itself best-effort: failing to repair the file
 * must not fail the read.
 */
export async function readHandoffFrontier(wikiDir: string): Promise<HandoffFrontier> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(handoffFrontierPath(wikiDir), "utf8"));
  } catch {
    return emptyHandoffFrontier();
  }
  if (!isFrontier(parsed)) return emptyHandoffFrontier();

  const entries = parsed.entries.filter(isFrontierEntry);
  const pending = parsed.pendingFlowSliceIds;
  const pendingFlowSliceIds = Array.isArray(pending)
    ? pending.filter((id): id is string => typeof id === "string")
    : [];
  const frontier: HandoffFrontier = {
    version: 1,
    entries,
    pendingFlowSliceIds,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  };

  const dropped = parsed.entries.length - entries.length;
  if (dropped > 0) {
    console.warn(
      `[handoff-frontier] dropped ${dropped} malformed ${dropped === 1 ? "entry" : "entries"} ` +
        `from ${handoffFrontierPath(wikiDir)}; keeping ${entries.length} valid, rewriting the file`,
    );
    try {
      await writeHandoffFrontier(wikiDir, frontier);
    } catch (error) {
      console.warn(
        "[handoff-frontier] could not rewrite the repaired frontier:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return frontier;
}

/** Atomic write — a cancelled run that never reaches this checkpoint leaves
 * the previous frontier intact and truthful. */
export async function writeHandoffFrontier(
  wikiDir: string,
  frontier: HandoffFrontier,
  now = new Date().toISOString(),
): Promise<void> {
  const path = handoffFrontierPath(wikiDir);
  await ensureWikiCacheDir(wikiDir);
  pruneFrontier(frontier);
  await atomicReplace(path, JSON.stringify({ ...frontier, updatedAt: now }, null, 2));
}

/* ------------------------------------------------------------------------ */
/* Batch operations — the frontier's public surface                          */
/* ------------------------------------------------------------------------ */

/**
 * One batch's run identity, minted once at preparation and carried through to
 * completion (COD-168). Both halves stamp the same `lastObservedRun`, so
 * "observed this run" means one thing: preparation used to mint `run-<now>`
 * and completion a second one minutes later, which made a single batch look
 * like two observations to anything reading the store.
 */
export type BatchRunId = string & { readonly __batchRun: unique symbol };

export function newBatchRunId(now = Date.now()): BatchRunId {
  return `run-${now}` as BatchRunId;
}

/** How the operations read cited source to fingerprint it. Injected so the
 *  ordering tests can drive evidence changes without a real repository. */
export type ReadSource = (path: string) => Promise<string>;

function sourceReader(cwd: string, override?: ReadSource): ReadSource {
  return override ?? repoFileReader(cwd);
}

async function fingerprinter(
  paths: readonly string[],
  read: ReadSource,
): Promise<(path: string) => string> {
  const hashes = await hashSliceFiles([...paths], read);
  return (path) => hashes[path] ?? MISSING_SOURCE_HASH;
}

/**
 * Prepare one Planning batch's frontier and return its flow lane (COD-168).
 *
 * **The step order is the invariant this operation exists to own.** It was
 * previously an eight-call sequence open-coded in `planning-ops`, where the
 * constraints below were invisible and one reordering away from silent
 * corruption:
 *
 * 1. **reconcile before stale** — remapping a vanished source slice to the
 *    current owner of a cited path may itself stale an entry (no owner), and
 *    both steps dissolve match groups. Reconciling second would fingerprint
 *    entries that are about to be re-homed or dropped.
 * 2. **stale before age** — {@link ageFrontier} only ages `unmatched` entries.
 *    Aging first would charge an observed run to an entry this very run found
 *    stale, pushing it toward `exhausted` on evidence that no longer holds.
 *    That is the double-count ADR-0046's lifecycle forbids.
 * 3. **stale before seed** — seeding recomputes fingerprints from the *same*
 *    hashes. Seed first and every seeded entry's fingerprint is refreshed
 *    before anyone compares it, so changed evidence is never detected and a
 *    match group built on it survives — exactly the "schedule a Flow from
 *    vanished evidence" failure the ADR rules out. Staling first lets the seed
 *    legitimately *revive* the entry, with `observedRuns` reset.
 * 4. **age before seed** — an entry observed for the first (or a fresh) time
 *    this run must not also be charged an observation for the run observing it.
 * 5. **match after seed** — this run's seeds are matchable evidence; matching
 *    first would defer every new join by a whole batch.
 * 6. **persist last** — {@link writeHandoffFrontier} prunes, and pruning ranks
 *    by state, so it must see the states this run settled on.
 *
 * Fail-open by contract (ADR-0046): a frontier failure degrades to pure
 * breadth planning and can never fail a Planning run.
 *
 * An **Area-scoped** plan gets no flow lane, and that exclusion lives here
 * rather than at the call site (ADR-0046): injecting cross-Area workflow work
 * into an explicit single-Area intent would violate the scope the user asked
 * for. Owning it means the frontier is never touched for an Area run — no
 * read, no aging, no write — so an Area plan cannot age or prune evidence that
 * a batch plan is responsible for.
 */
export async function prepareFrontierBatch(input: {
  wikiDir: string;
  cwd: string;
  runId: BatchRunId;
  /** `area` = an explicit single-Area intent; see the flow-lane exclusion. */
  scope: "batch" | "area";
  slices: readonly PlanningSlice[];
  edges: readonly ImportEdge[];
  liveGaps: ReadonlySet<string>;
  scoutBudget: number;
  readSource?: ReadSource;
}): Promise<FlowLanePlan> {
  if (input.scope === "area") return { flowSlices: [], pendingFlowSliceIds: [] };
  try {
    const frontier = await readHandoffFrontier(input.wikiDir);
    const citedPaths = new Set([
      ...frontier.entries.flatMap((entry) => entry.citedPaths),
      ...input.slices.flatMap((slice) =>
        (slice.frontierEdges ?? []).flatMap((edge) => [edge.from, edge.to]),
      ),
    ]);
    const hashOf = await fingerprinter(
      [...citedPaths],
      sourceReader(input.cwd, input.readSource),
    );

    reconcileFrontierSlices(frontier, input.slices);
    markStaleEvidence(frontier, hashOf);
    ageFrontier(frontier);
    seedImportFrontier({
      frontier,
      runId: input.runId,
      hashOf,
      slices: input.slices,
    });
    matchExactFrontier(frontier);

    // `hasFlowWork` is true because whether flow work exists is precisely what
    // planFlowLane determines; a zero budget here would suppress the lane
    // before it could answer. Overflow pauses as pending, never fails.
    const flow = planFlowLane({
      frontier,
      slices: input.slices,
      edges: input.edges,
      liveGaps: input.liveGaps,
      budget: flowLaneBudget(input.scoutBudget, true),
    });
    frontier.pendingFlowSliceIds = flow.pendingFlowSliceIds;
    await writeHandoffFrontier(input.wikiDir, frontier);
    return flow;
  } catch (error) {
    // Fail-open is the ADR-0046/0049 contract, so nothing is rethrown — but
    // what reaches here is no longer expected. Missing or corrupt state is
    // absorbed by `readHandoffFrontier` before any step runs, and unreadable
    // cited source hashes as a sentinel. So an error here is either a
    // repository read failure or a programming error, and the log has to say
    // which and why, loudly, since the run itself will look healthy.
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error(
      `[handoff-frontier] batch preparation failed; degrading this batch to breadth-only ` +
        `planning (no flow lane). ${isExpectedIoFailure(error) ? "I/O failure" : "UNEXPECTED — likely a bug"}: ${detail}`,
    );
    return { flowSlices: [], pendingFlowSliceIds: [] };
  }
}

/** The failures the fail-open path is *meant* to absorb: the repository or
 * the `.cache` file could not be read or written. Anything else is a bug. */
function isExpectedIoFailure(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code);
}

/**
 * Fold one completed batch into the frontier (COD-168): record the scouts'
 * semantic Handoffs, match exact keys mechanically, resolve the bounded alias
 * pairs through the injected comparator, and mark the run's scheduled boundary
 * slices proposed.
 *
 * Ordering here is thinner but not free: recording before matching is what lets
 * this run's Handoffs join at all, and `markProposedGroups` runs last because
 * only a group that survived matching has earned `proposed`.
 *
 * Persisted only when the run was not cancelled — a cancelled run leaves the
 * prior frontier intact and every workflow still eligible (ADR-0046).
 *
 * `resolveAliases` is the seam for the one bounded semantic comparison: the
 * Agent-backed adapter lives in `frontier-update.ts`, so this module stays free
 * of Agent dependencies and tests pass a deterministic fake.
 */
export async function completeFrontierBatch(input: {
  wikiDir: string;
  cwd: string;
  runId: BatchRunId;
  scouts: readonly ScoutResult[];
  slices: readonly PlanningSlice[];
  resolveAliases: (pairs: readonly AliasPair[]) => Promise<{ aId: string; bId: string }[]>;
  signal?: AbortSignal;
  readSource?: ReadSource;
}): Promise<void> {
  if (input.signal?.aborted) return;
  const frontier = await readHandoffFrontier(input.wikiDir);
  const slicesById = new Map(input.slices.map((slice) => [slice.id, slice]));
  const citedPaths = new Set(
    input.scouts.flatMap((scout) => slicesById.get(scout.sliceId)?.seedGaps ?? []),
  );
  const hashOf = await fingerprinter(
    [...citedPaths],
    sourceReader(input.cwd, input.readSource),
  );

  recordScoutHandoffs({
    frontier,
    runId: input.runId,
    hashOf,
    scouts: input.scouts,
    slicesById,
  });
  matchExactFrontier(frontier);

  const pairs = aliasCandidatePairs(frontier);
  if (pairs.length > 0) {
    applyAliasMatches(frontier, await input.resolveAliases(pairs));
  }
  markProposedGroups(
    frontier,
    input.slices.map((slice) => slice.id),
  );

  if (input.signal?.aborted) return;
  await writeHandoffFrontier(input.wikiDir, frontier);
}

/**
 * The individual frontier steps, reachable for unit tests only.
 *
 * The steps are no longer part of this module's interface (COD-168): callers
 * get {@link prepareFrontierBatch} and {@link completeFrontierBatch}, which own
 * the orderings documented above. Tests that exercise one step in isolation go
 * through here, so the fact that they reach past the interface stays visible at
 * the import site.
 */
export const _frontierInternals = {
  ageFrontier,
  aliasCandidatePairs,
  applyAliasMatches,
  emptyHandoffFrontier,
  flowLaneBudget,
  frontierEntryId,
  frontierFingerprint,
  frontierMatchGroup,
  markProposedGroups,
  markStaleEvidence,
  matchExactFrontier,
  normalizeFrontierKey,
  planFlowLane,
  pruneFrontier,
  reconcileFrontierSlices,
  recordScoutHandoffs,
  seedImportFrontier,
} as const;
