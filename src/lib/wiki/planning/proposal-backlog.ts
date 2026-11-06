import { z, type ZodType } from "zod";
import { sha256Hex, shortSha } from "@/lib/util/hash";
import { repoFileReader } from "@/lib/util/repo-file";
import { normalizeTitleKey } from "@/lib/util/title-key";
import { findDuplicate } from "@/lib/wiki/search/expand";
import { planningBacklogLockDir, planningBacklogPath } from "@/lib/wiki/store/layout";
import { ensureWikiCacheDir } from "@/lib/wiki/store/wiki-dir-hygiene";
import { lenientArray, persistedState } from "@/lib/wiki/store/versioned-artifact";
import { activeDecisionFor } from "./planning-decisions";
import { type PlanningDecision } from "./planning-contract";
import type { PlanningSlice } from "./planning-slices";
import type { DraftPage } from "./outline-state";
import type { EvidenceProposedPage } from "./merge-run";
import type { RoutingMap } from "@/lib/wiki/store/routing-map";
import { hashSliceFiles } from "./scout-cache";
import {
  applyTransition,
  BACKLOG_STATUSES,
  canApply,
  type ProposalBacklogStatus,
  type ProposalTransition,
} from "./proposal-status";
import type { ScoutResult } from "./scout-schema";

const PLANNING_BACKLOG_VERSION = 1;

export type ProposalBacklogEntry = DraftPage & {
  status: ProposalBacklogStatus;
  createdAt: string;
  updatedAt: string;
  sourceFiles: string[];
  sourceHashes: Record<string, string>;
  sliceEvidenceHashes: Record<string, string>;
  localEvidenceHashes: Record<string, string>;
  forcedParent: string | null;
};

type ProposalBacklogSourceReader = (path: string) => Promise<string>;

function stable(value: unknown): string {
  return sha256Hex(JSON.stringify(value));
}

function localEvidenceHash(slice: PlanningSlice): string {
  return stable({ areas: slice.areaContext ?? [], nearby: slice.nearbyPages });
}

/**
 * Project a single operation's source snapshot onto one proposal or entry.
 * `hashSliceFiles` has already read and hashed every unique path in the
 * operation, including unreadable paths' sentinel values, so this projection
 * must not read anything itself.
 */
function sourceHashesFor(
  snapshot: Record<string, string>,
  sourceFiles: readonly string[],
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const path of [...new Set(sourceFiles)].sort()) hashes[path] = snapshot[path];
  return hashes;
}

function proposalBacklogId(proposal: EvidenceProposedPage): string {
  // A persisted id: the 24-hex truncation and the title-key policy are both
  // part of the on-disk format, not a formatting choice.
  return `proposal-${shortSha(
    JSON.stringify({
      title: normalizeTitleKey(proposal.title),
      type: proposal.type,
      evidence: proposal.evidence.evidenceHash,
    }),
    24,
  )}`;
}

/** Every `*Hashes` map. A record schema rules out `null` and arrays —
 * `typeof null === "object"` is exactly the slip that let `sourceHashes: null`
 * through and made `Object.keys(null)` fail the whole refresh. */
const HashesSchema = z.record(z.string(), z.string());

/**
 * One entry, checked at the read boundary for the fields the invalidation pass
 * dereferences without guards; the rest of the `DraftPage` passes through as
 * written. An entry that fails is dropped on its own (`lenientArray`) —
 * ADR-0035: backlog corruption loses cached work, never fails the pass that
 * would have re-validated its siblings.
 */
const EntrySchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  topic: z.string(),
  status: z.enum(BACKLOG_STATUSES as [ProposalBacklogStatus, ...ProposalBacklogStatus[]]),
  sourceFiles: z.array(z.string()),
  candidate_references: z.array(z.unknown()),
  evidence: z.looseObject({
    sourceSliceIds: z.array(z.unknown()),
    targetFiles: z.array(z.unknown()),
    nearbyPageIds: z.array(z.unknown()),
    areaIds: z.array(z.unknown()),
  }),
  sourceHashes: HashesSchema,
  sliceEvidenceHashes: HashesSchema,
  localEvidenceHashes: HashesSchema,
}) as unknown as ZodType<ProposalBacklogEntry>;

type BacklogFile = { entries: ProposalBacklogEntry[] };

function backlogState(wikiDir: string) {
  return persistedState<BacklogFile>({
    path: planningBacklogPath(wikiDir),
    version: PLANNING_BACKLOG_VERSION,
    schema: z.object({ entries: lenientArray(EntrySchema) }),
    empty: () => ({ entries: [] }),
    lockDir: planningBacklogLockDir(wikiDir),
    ensureDir: () => ensureWikiCacheDir(wikiDir),
  });
}

export async function readProposalBacklog(wikiDir: string): Promise<ProposalBacklogEntry[]> {
  return (await backlogState(wikiDir).read()).entries;
}

export async function persistMergedProposals(input: {
  cwd: string;
  wikiDir: string;
  proposals: readonly EvidenceProposedPage[];
  scouts: readonly ScoutResult[];
  slices: readonly PlanningSlice[];
  forcedParent?: string | null;
  now?: string;
  /** Operation-count test seam; defaults to reading from `cwd`. */
  readSourceFile?: ProposalBacklogSourceReader;
}): Promise<DraftPage[]> {
  const now = input.now ?? new Date().toISOString();
  const scoutBySlice = new Map(input.scouts.map((scout) => [scout.sliceId, scout]));
  const sliceById = new Map(input.slices.map((slice) => [slice.id, slice]));
  // Keyed by id, not appended: a merge Agent can emit the same proposal twice
  // (same normalized title + type + evidence ⇒ same `proposalBacklogId`), and
  // two `DraftPage`s sharing one id break every `find`/`findIndex` downstream —
  // an approved batch row with a duplicate id never leaves "queued".
  const draftsById = new Map<string, DraftPage>();
  const freshById = new Map<string, ProposalBacklogEntry>();

  const prepared = input.proposals.map((proposal) => {
    const id = proposalBacklogId(proposal);
    const sourceSlices = proposal.evidence.sourceSliceIds
      .map((sliceId) => sliceById.get(sliceId))
      .filter((slice): slice is PlanningSlice => Boolean(slice));
    const sourceFiles = [...new Set(sourceSlices.flatMap((slice) => [
      ...slice.seedGaps,
      ...slice.contextFiles,
    ]))].sort();
    return { id, proposal, sourceSlices, sourceFiles };
  });
  const sourceFiles = [...new Set(prepared.flatMap((item) => item.sourceFiles))].sort();
  const readSourceFile = input.readSourceFile ?? repoFileReader(input.cwd);
  const sourceSnapshot = await hashSliceFiles(sourceFiles, readSourceFile);

  // Hashing all proposal source files is slow, so it runs *once* outside the
  // update; only the merge below is serialized against other writers.
  // Each proposal receives a projection of this operation-local snapshot.
  for (const { id, proposal, sourceSlices, sourceFiles } of prepared) {
    const sourceHashes = sourceHashesFor(sourceSnapshot, sourceFiles);
    const draft: DraftPage = {
      id,
      origin: "agent",
      title: proposal.title,
      type: proposal.type,
      purpose: proposal.purpose,
      topic: proposal.topic,
      candidate_references: proposal.candidate_references,
      evidence: proposal.evidence,
    };
    const entry: ProposalBacklogEntry = {
      ...draft,
      status: "ready",
      // Provisional: replaced under the write queue by the prior entry's
      // `createdAt`, read there so a concurrent writer can't be clobbered.
      createdAt: now,
      updatedAt: now,
      sourceFiles,
      sourceHashes,
      sliceEvidenceHashes: Object.fromEntries(
        proposal.evidence.sourceSliceIds.map((sliceId) => [
          sliceId,
          scoutBySlice.get(sliceId)?.evidenceHash ?? "",
        ]),
      ),
      localEvidenceHashes: Object.fromEntries(
        sourceSlices.map((slice) => [slice.id, localEvidenceHash(slice)]),
      ),
      forcedParent: input.forcedParent ?? null,
    };
    draftsById.set(id, draft);
    freshById.set(id, entry);
  }

  await backlogState(input.wikiDir).update(({ entries }) => {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const [id, entry] of freshById) {
      byId.set(id, { ...entry, createdAt: byId.get(id)?.createdAt ?? entry.createdAt });
    }
    return { entries: [...byId.values()] };
  });
  return [...draftsById.values()];
}

/**
 * When this process started, to the nearest module-load. Every `generating`
 * claim a run in *this* process made is stamped after it.
 */
const PROCESS_STARTED_AT = Date.now() - Math.floor(process.uptime() * 1_000);

/**
 * Whether a `generating` claim was left behind by a process that is gone.
 *
 * Nothing about run liveness is durable. The run registry, its cancellation
 * tokens and its heartbeats all live on `globalThis` (`run-ownership`) and die
 * with the process, and a backlog entry does not record a run id — so the only
 * persisted evidence about a claim is the `updatedAt` that
 * `transitionProposalBacklog` stamped when the batch runner claimed it. One
 * Node process owns a wiki at a time (ADR-0011), so a claim stamped *before*
 * this process started cannot belong to a run this process could still finish:
 * `start` ran, and the `complete`/`fail` that answers it never will.
 *
 * An unparseable timestamp counts as stranded — a live claim always carries the
 * ISO string the write queue just wrote.
 */
function claimIsStranded(entry: ProposalBacklogEntry): boolean {
  const claimedAt = Date.parse(entry.updatedAt);
  return !Number.isFinite(claimedAt) || claimedAt < PROCESS_STARTED_AT;
}

/**
 * Recovery sweep for entries stranded mid-generation by a stopped process
 * (ADR-0038).
 *
 * `runOnePage` moves an entry `approved → generating` before it invokes an
 * Agent and back out again on `complete`/`fail`. Kill the server in between and
 * the entry keeps a claim nothing will ever answer: `mayInvokeAgent` reports it
 * as already holding Agent capacity, and `complete`/`fail` are the only moves
 * legal from there, so no later pass can pick it up.
 *
 * `fail` is the move ADR-0038 gives to "generation did not finish": it returns
 * the entry to `approved`, keeping the authorization the user granted so the
 * work may be retried inside it rather than needing re-approval. Every move
 * carries `expect: "generating"`, so a claim made after the snapshot — by a run
 * that really is live — is refused as superseded instead of recovered out from
 * under the Agent writing its Page.
 */
export async function sweepStrandedProposals(input: {
  wikiDir: string;
  now?: string;
  /** Liveness override; defaults to "claimed before this process started". */
  isStranded?: (entry: ProposalBacklogEntry) => boolean;
}): Promise<ProposalTransitionResult> {
  const isStranded = input.isStranded ?? claimIsStranded;
  const stranded = (await readProposalBacklog(input.wikiDir)).filter(
    (entry) => entry.status === "generating" && isStranded(entry),
  );
  return transitionProposalBacklog(
    input.wikiDir,
    stranded.map((entry) => ({
      id: entry.id,
      transition: "fail" as const,
      expect: "generating" as const,
    })),
    input.now,
  );
}

function decisionTransition(
  entry: ProposalBacklogEntry,
  decisions: readonly PlanningDecision[],
  map: RoutingMap,
): ProposalTransition | null {
  const decision = activeDecisionFor(decisions, entry, map);
  if (!decision) return null;
  if (decision.reason === "defer") return "defer";
  if (decision.reason === "not-useful") return "dismiss";
  return "cover";
}

function sourceHashesEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const canonical = (value: Record<string, string>) =>
    Object.keys(value).sort().map((path) => [path, value[path]]);
  return stable(canonical(a)) === stable(canonical(b));
}

function plausiblyOverlapsCurrentWiki(entry: ProposalBacklogEntry, map: RoutingMap): boolean {
  if (findDuplicate(map, entry.title)) return true;
  if (entry.evidence?.nearbyPageIds.some((id) => map.pages.some((page) => page.id === id))) return true;
  const paths = new Set(entry.candidate_references.map((reference) => reference.path));
  if (map.pages.some((page) => page.references.some((path) => paths.has(path)))) return true;
  return map.pages.some((page) =>
    entry.evidence?.areaIds.includes(page.id) || page.parent === entry.forcedParent,
  );
}

/**
 * The one ADR-0035 invalidation rule: a backlog entry is re-validated when it
 * is *read*, against current source hashes, the slices it was scouted from,
 * durable decisions, the complete Routing map, and the live Gap list. Nothing
 * pushes invalidation at the moment a Page or Area changes.
 *
 * That is deliberate, not an omission. A push predicate only ever sees the one
 * Page or Area being written, so it cannot answer the questions the statuses
 * actually turn on — "is every target file still a gap?", "does the current
 * Routing map already hold this title?" — and an entry it missed would be
 * corrected by this pass anyway. Two such predicates once lived here as
 * exported twins of `plausiblyOverlapsCurrentWiki`; nothing but their own test
 * ever called them, and they are gone (COD-178). Statuses change here.
 */
export async function refreshProposalBacklog(input: {
  cwd: string;
  wikiDir: string;
  map: RoutingMap;
  liveGapFiles: readonly string[];
  slices: readonly PlanningSlice[];
  decisions: readonly PlanningDecision[];
  forcedParentByArea?: Record<string, string | null>;
  now?: string;
  /** Operation-count test seam; defaults to reading from `cwd`. */
  readSourceFile?: ProposalBacklogSourceReader;
}): Promise<ProposalBacklogEntry[]> {
  const sliceById = new Map(input.slices.map((slice) => [slice.id, slice]));
  const gaps = new Set(input.liveGapFiles);
  const now = input.now ?? new Date().toISOString();
  // Re-hashing every entry's source files is slow, so it runs against a
  // snapshot taken outside the write queue. Only the *statuses* it derives are
  // carried into the queue and re-applied to a freshly read array there — the
  // whole-array write this used to do dropped anything a concurrent
  // `persistMergedProposals` had added while the hashing ran.
  // Release phantom Agent claims first, so the derivation below sees the
  // status a stranded entry actually rests in rather than a `generating` no
  // runner will ever answer. Usually a no-op and always cheap: it moves only
  // entries claimed before this process started.
  await sweepStrandedProposals({ wikiDir: input.wikiDir, now });
  const snapshot = await readProposalBacklog(input.wikiDir);
  const sourceFiles = [...new Set(snapshot.flatMap((entry) => entry.sourceFiles))].sort();
  const readSourceFile = input.readSourceFile ?? repoFileReader(input.cwd);
  const currentSourceSnapshot = await hashSliceFiles(sourceFiles, readSourceFile);
  const moves: ProposalBacklogMove[] = [];
  for (const entry of snapshot) {
    const currentHashes = sourceHashesFor(currentSourceSnapshot, entry.sourceFiles);
    const transition = ((): ProposalTransition | null => {
      if (!sourceHashesEqual(entry.sourceHashes, currentHashes)) return "stale";
      if (entry.evidence?.sourceSliceIds.some((sliceId) => {
        const slice = sliceById.get(sliceId);
        return slice && entry.localEvidenceHashes[sliceId] !== localEvidenceHash(slice);
      })) return "stale";
      if (entry.evidence?.areaIds.some((areaId) => {
        if (!input.forcedParentByArea || !(areaId in input.forcedParentByArea)) return false;
        return input.forcedParentByArea[areaId] !== entry.forcedParent;
      })) return "stale";
      if (
        entry.evidence?.targetFiles.length &&
        entry.evidence.targetFiles.every((path) => !gaps.has(path))
      ) return "cover";
      const decided = decisionTransition(entry, input.decisions, input.map);
      if (decided) return decided;
      if (plausiblyOverlapsCurrentWiki(entry, input.map) && findDuplicate(input.map, entry.title)) {
        return "cover";
      }
      // A process may have stopped after approval or generation started. If
      // live truth still says the proposal is a fresh gap, return it to review.
      return "reclaim";
    })();
    // Legality against the status this was decided from, so an entry that is
    // already where the rules want it proposes nothing. `expect` then carries
    // that status into the write queue: this pass hashes every source file
    // outside the queue, and an entry a batch runner claimed while that ran
    // must keep the claim, not be recovered out from under it (ADR-0038).
    if (!transition || !canApply(entry.status, transition)) continue;
    moves.push({ id: entry.id, transition, expect: entry.status });
  }

  await transitionProposalBacklog(input.wikiDir, moves, now);
  return readProposalBacklog(input.wikiDir);
}

/** One named move against one entry. */
type ProposalBacklogMove = {
  id: string;
  transition: ProposalTransition;
  /**
   * The status the move was decided against. When the live entry has since
   * moved on, the move is refused as superseded rather than applied on top of
   * a decision another writer made first.
   */
  expect?: ProposalBacklogStatus;
};

type ProposalMoveRefusal = {
  id: string;
  transition: ProposalTransition;
  /** Live status at the time of the refusal; absent when the id is unknown. */
  status?: ProposalBacklogStatus;
  reason: "illegal" | "superseded" | "unknown";
};

type ProposalTransitionResult = {
  applied: string[];
  refused: ProposalMoveRefusal[];
};

/**
 * Apply named transitions to backlog entries, atomically against every other
 * backlog writer.
 *
 * Legality is checked here rather than at the call site, and against the entry
 * as read *inside* the write queue — the only place the live status is
 * knowable. That is what makes the two guards meaningful: `illegal` says the
 * rules forbid the move, `superseded` says another writer legitimately got
 * there first. Neither throws; a refused move leaves its entry untouched and
 * is reported for the caller to log.
 */
export async function transitionProposalBacklog(
  wikiDir: string,
  moves: readonly ProposalBacklogMove[],
  now = new Date().toISOString(),
): Promise<ProposalTransitionResult> {
  if (moves.length === 0) return { applied: [], refused: [] };
  const result: ProposalTransitionResult = { applied: [], refused: [] };
  await backlogState(wikiDir).update(({ entries }) => {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    let changed = false;
    for (const move of moves) {
      const entry = byId.get(move.id);
      if (!entry) {
        result.refused.push({ id: move.id, transition: move.transition, reason: "unknown" });
        continue;
      }
      if (move.expect !== undefined && move.expect !== entry.status) {
        result.refused.push({
          id: move.id,
          transition: move.transition,
          status: entry.status,
          reason: "superseded",
        });
        continue;
      }
      const next = applyTransition(entry.status, move.transition);
      if (next === null) {
        result.refused.push({
          id: move.id,
          transition: move.transition,
          status: entry.status,
          reason: "illegal",
        });
        continue;
      }
      result.applied.push(move.id);
      if (next === entry.status) continue;
      entry.status = next;
      entry.updatedAt = now;
      changed = true;
    }
    return changed ? { entries } : undefined;
  });
  return result;
}

/** Apply one transition to several entries. */
export function transitionProposals(
  wikiDir: string,
  ids: readonly string[],
  transition: ProposalTransition,
): Promise<ProposalTransitionResult> {
  return transitionProposalBacklog(
    wikiDir,
    [...new Set(ids)].map((id) => ({ id, transition })),
  );
}

/**
 * The Areas an entry spreads over, for the round-robin that keeps one Area
 * from monopolizing a review batch. Source slice ids stand in when the entry
 * carries no Area — a slice is the finest partition available then, so the
 * fairness rule still has something to spread across.
 */
function entryAreaKeys(entry: ProposalBacklogEntry): readonly string[] {
  return entry.evidence?.areaIds.length
    ? entry.evidence.areaIds
    : (entry.evidence?.sourceSliceIds ?? []);
}

export function readyBacklogDrafts(
  entries: readonly ProposalBacklogEntry[],
  sliceIds: readonly string[],
  limit: number,
): DraftPage[] {
  const selected = new Set(sliceIds);
  const candidates = entries
    .filter(
      (entry) =>
        entry.status === "ready" &&
        entry.evidence?.sourceSliceIds.some((sliceId) => selected.has(sliceId)),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  const chosen: ProposalBacklogEntry[] = [];
  const coveredAreas = new Set<string>();
  const coveredGaps = new Set<string>();
  const capacity = Math.max(0, limit);
  while (chosen.length < capacity && candidates.length > 0) {
    let bestIndex = 0;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < candidates.length; index += 1) {
      const entry = candidates[index];
      const areaKeys = entryAreaKeys(entry);
      const newAreas = areaKeys.filter((areaId) => !coveredAreas.has(areaId)).length;
      const newGaps = (entry.evidence?.targetFiles ?? [])
        .filter((path) => !coveredGaps.has(path)).length;
      const crossArea = Math.max(0, areaKeys.length - 1);
      const score = newAreas * 1_000_000 + newGaps * 10_000 + crossArea * 100 +
        (entry.evidence?.targetFiles.length ?? 0);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    const [entry] = candidates.splice(bestIndex, 1);
    chosen.push(entry);
    entryAreaKeys(entry).forEach((areaId) => coveredAreas.add(areaId));
    entry.evidence?.targetFiles.forEach((path) => coveredGaps.add(path));
  }
  return chosen
    .map((entry) => ({
      id: entry.id,
      origin: entry.origin,
      title: entry.title,
      type: entry.type,
      purpose: entry.purpose,
      topic: entry.topic,
      candidate_references: entry.candidate_references,
      area_files: entry.area_files,
      evidence: entry.evidence,
    }));
}
