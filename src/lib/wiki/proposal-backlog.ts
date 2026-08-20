import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findDuplicate } from "./expand";
import { planningBacklogLockDir, planningBacklogPath } from "./layout";
import { atomicReplace } from "./atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { activeDecisionFor, type PlanningDecision } from "./planning-decisions";
import type { PlanningSlice } from "./planning-slices";
import type { DraftPage } from "./outline-state";
import type { EvidenceProposedPage } from "./merge-run";
import type { RoutingMap } from "./routing-map";
import type { ScoutResult } from "./scout-run";
import { hashSliceFiles } from "./scout-cache";

export const PLANNING_BACKLOG_VERSION = 1;

export type ProposalBacklogStatus =
  | "ready"
  | "approved"
  | "generating"
  | "covered"
  | "stale"
  | "deferred"
  | "not-useful";

export type ProposalBacklogEntry = DraftPage & {
  status: ProposalBacklogStatus;
  createdAt: string;
  updatedAt: string;
  sourceFiles: string[];
  sourceHashes: Record<string, string>;
  sliceEvidenceHashes: Record<string, string>;
  localEvidenceHashes: Record<string, string>;
  forcedParent: string | null;
  /** Current live review/evidence fingerprint when a campaign has reviewed it. */
  reviewHash?: string;
};

type BacklogFile = { version: number; entries: ProposalBacklogEntry[] };
export type ProposalBacklogSourceReader = (path: string) => Promise<string>;

const BACKLOG_STATUSES = new Set<ProposalBacklogStatus>([
  "ready",
  "approved",
  "generating",
  "covered",
  "stale",
  "deferred",
  "not-useful",
]);

function stable(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function canonicalReviewValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalReviewValue);
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort()
      .map((key) => [key, canonicalReviewValue(object[key])]),
  );
}

function reviewStable(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalReviewValue(value)), "utf8")
    .digest("hex");
}

function localEvidenceHash(slice: PlanningSlice): string {
  return stable({ areas: slice.areaContext ?? [], nearby: slice.nearbyPages });
}
export type ProposalReviewEvidenceSnapshot = {
  sourceHashes: Record<string, string>;
  sliceEvidenceHashes: Record<string, string>;
  localEvidenceHashes: Record<string, string>;
  parentEvidence: unknown;
  liveTargetFiles: readonly string[];
  decisionEvidence: unknown;
};

/** The local slice context used by both backlog refresh and campaign CAS. */
export function proposalLocalEvidenceHash(slice: PlanningSlice): string {
  return localEvidenceHash(slice);
}

/** Deterministic fingerprint shown to a reviewer and required for approval. */
export function proposalReviewHash(
  entry: ProposalBacklogEntry,
  snapshot: ProposalReviewEvidenceSnapshot,
): string {
  return reviewStable({
    version: 2,
    proposal: {
      id: entry.id,
      origin: entry.origin,
      title: entry.title,
      type: entry.type,
      purpose: entry.purpose,
      topic: entry.topic,
      candidateReferences: entry.candidate_references,
      areaFiles: entry.area_files ?? [],
      evidence: entry.evidence ?? null,
      sourceFiles: entry.sourceFiles,
      forcedParent: entry.forcedParent,
    },
    currentEvidence: {
      sourceHashes: snapshot.sourceHashes,
      sliceEvidenceHashes: snapshot.sliceEvidenceHashes,
      localEvidenceHashes: snapshot.localEvidenceHashes,
      parentEvidence: snapshot.parentEvidence,
      liveTargetFiles: snapshot.liveTargetFiles,
      decisionEvidence: snapshot.decisionEvidence,
    },
  });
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

export function proposalBacklogId(proposal: EvidenceProposedPage): string {
  return `proposal-${stable({
    title: proposal.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(),
    type: proposal.type,
    evidence: proposal.evidence.evidenceHash,
  }).slice(0, 24)}`;
}

function isEntry(value: unknown): value is ProposalBacklogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ProposalBacklogEntry>;
  return (
    typeof entry.id === "string" &&
    typeof entry.title === "string" &&
    typeof entry.topic === "string" &&
    typeof entry.status === "string" &&
    BACKLOG_STATUSES.has(entry.status as ProposalBacklogStatus) &&
    Array.isArray(entry.sourceFiles) &&
    Array.isArray(entry.candidate_references) &&
    Boolean(entry.evidence) &&
    typeof entry.sourceHashes === "object" &&
    typeof entry.sliceEvidenceHashes === "object" &&
    typeof entry.localEvidenceHashes === "object"
  );
}

export async function readProposalBacklog(wikiDir: string): Promise<ProposalBacklogEntry[]> {
  try {
    const parsed = JSON.parse(await readFile(planningBacklogPath(wikiDir), "utf8")) as BacklogFile;
    if (parsed.version !== PLANNING_BACKLOG_VERSION || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(isEntry);
  } catch {
    return [];
  }
}

const writes = new Map<string, Promise<unknown>>();

async function writeBacklogFile(path: string, entries: ProposalBacklogEntry[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({ version: PLANNING_BACKLOG_VERSION, entries } satisfies BacklogFile, null, 2),
  );
}

/**
 * Serialize a backlog read-modify-write against a per-path Promise chain and a
 * cross-process directory lock. The *read* has to happen inside `work` —
 * every writer here replaces the whole `entries` array, so a snapshot taken
 * before either guard would silently overwrite whatever landed while it
 * waited. Expensive preparation belongs outside; only the merge belongs here.
 */
async function enqueueBacklogWrite<T>(wikiDir: string, work: () => Promise<T>): Promise<T> {
  const path = planningBacklogPath(wikiDir);
  const prior: Promise<unknown> = writes.get(path) ?? Promise.resolve();
  const next = prior.catch(() => {}).then(() =>
    withCrossProcessLock(planningBacklogLockDir(wikiDir), work),
  );
  writes.set(path, next);
  try {
    return await next;
  } finally {
    if (writes.get(path) === next) writes.delete(path);
  }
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
  const readSourceFile = input.readSourceFile ?? ((path: string) =>
    readFile(join(input.cwd, path), "utf8"));
  const sourceSnapshot = await hashSliceFiles(sourceFiles, readSourceFile);

  // Hashing all proposal source files is slow, so it runs *once* outside the
  // write queue; only the merge below is serialized against other writers.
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

  const path = planningBacklogPath(input.wikiDir);
  await enqueueBacklogWrite(input.wikiDir, async () => {
    const byId = new Map(
      (await readProposalBacklog(input.wikiDir)).map((entry) => [entry.id, entry]),
    );
    for (const [id, entry] of freshById) {
      byId.set(id, { ...entry, createdAt: byId.get(id)?.createdAt ?? entry.createdAt });
    }
    await writeBacklogFile(path, [...byId.values()]);
  });
  return [...draftsById.values()];
}

function decisionStatus(
  entry: ProposalBacklogEntry,
  decisions: readonly PlanningDecision[],
  map: RoutingMap,
): ProposalBacklogStatus | null {
  const decision = activeDecisionFor(decisions, entry, map);
  if (!decision) return null;
  if (decision.reason === "defer") return "deferred";
  if (decision.reason === "not-useful") return "not-useful";
  return "covered";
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
  /** Campaign refresh preserves fresh approved/generating entries. */
  preserveActiveStatuses?: boolean;
}): Promise<ProposalBacklogEntry[]> {
  const sliceById = new Map(input.slices.map((slice) => [slice.id, slice]));
  const gaps = new Set(input.liveGapFiles);
  const now = input.now ?? new Date().toISOString();
  // Re-hashing every entry's source files is slow, so it runs against a
  // snapshot taken outside the write queue. Only the *statuses* it derives are
  // carried into the queue and re-applied to a freshly read array there — the
  // whole-array write this used to do dropped anything a concurrent
  // `persistMergedProposals` had added while the hashing ran.
  const snapshot = await readProposalBacklog(input.wikiDir);
  const sourceFiles = [...new Set(snapshot.flatMap((entry) => entry.sourceFiles))].sort();
  const readSourceFile = input.readSourceFile ?? ((path: string) =>
    readFile(join(input.cwd, path), "utf8"));
  const currentSourceSnapshot = await hashSliceFiles(sourceFiles, readSourceFile);
  const statusById = new Map<string, ProposalBacklogStatus>();
  for (const entry of snapshot) {
    const currentHashes = sourceHashesFor(currentSourceSnapshot, entry.sourceFiles);
    let status = entry.status;
    if (!sourceHashesEqual(entry.sourceHashes, currentHashes)) {
      status = "stale";
    } else if (entry.evidence?.sourceSliceIds.some((sliceId) => {
      const slice = sliceById.get(sliceId);
      return slice && entry.localEvidenceHashes[sliceId] !== localEvidenceHash(slice);
    })) {
      status = "stale";
    } else if (entry.evidence?.areaIds.some((areaId) => {
      if (!input.forcedParentByArea || !(areaId in input.forcedParentByArea)) return false;
      return input.forcedParentByArea[areaId] !== entry.forcedParent;
    })) {
      status = "stale";
    } else if (
      entry.evidence?.targetFiles.length &&
      entry.evidence.targetFiles.every((path) => !gaps.has(path))
    ) {
      status = "covered";
    } else {
      const decided = decisionStatus(entry, input.decisions, input.map);
      if (decided) status = decided;
      else if (plausiblyOverlapsCurrentWiki(entry, input.map) && findDuplicate(input.map, entry.title)) {
        status = "covered";
      } else if (status !== "ready" &&
        !(input.preserveActiveStatuses && (status === "approved" || status === "generating"))
      ) {
        // A process may have stopped after approval/generation started. If live
        // truth still says the proposal is a fresh gap, return it to review.
        status = "ready";
      }
    }
    statusById.set(entry.id, status);
  }

  const path = planningBacklogPath(input.wikiDir);
  return enqueueBacklogWrite(input.wikiDir, async () => {
    const entries = await readProposalBacklog(input.wikiDir);
    let changed = false;
    for (const entry of entries) {
      const status = statusById.get(entry.id);
      if (status === undefined || status === entry.status) continue;
      entry.status = status;
      entry.updatedAt = now;
      changed = true;
    }
    if (changed) await writeBacklogFile(path, entries);
    return entries;
  });
}

export async function mutateProposalBacklog<T>(
  wikiDir: string,
  update: (entries: ProposalBacklogEntry[]) => Promise<{
    entries: ProposalBacklogEntry[];
    result: T;
  }>,
): Promise<T> {
  const path = planningBacklogPath(wikiDir);
  return enqueueBacklogWrite(wikiDir, async () => {
    const current = await readProposalBacklog(wikiDir);
    const updated = await update(current);
    await writeBacklogFile(path, updated.entries);
    return updated.result;
  });
}
export async function updateProposalBacklogStatus(
  wikiDir: string,
  ids: readonly string[],
  status: ProposalBacklogStatus,
): Promise<void> {
  const wanted = new Set(ids);
  const path = planningBacklogPath(wikiDir);
  await enqueueBacklogWrite(wikiDir, async () => {
    const entries = await readProposalBacklog(wikiDir);
    const now = new Date().toISOString();
    let changed = false;
    for (const entry of entries) {
      if (!wanted.has(entry.id)) continue;
      entry.status = status;
      entry.updatedAt = now;
      changed = true;
    }
    if (changed) await writeBacklogFile(path, entries);
  });
}

function draftFromBacklogEntry(entry: ProposalBacklogEntry): DraftPage {
  return {
    id: entry.id,
    origin: entry.origin,
    title: entry.title,
    type: entry.type,
    purpose: entry.purpose,
    topic: entry.topic,
    candidate_references: entry.candidate_references,
    area_files: entry.area_files,
    evidence: entry.evidence,
  };
}

/** Campaign refresh gives reviewed entries priority over merely ready work. */
export function campaignBacklogDrafts(
  entries: readonly ProposalBacklogEntry[],
  eligibleSliceIds: readonly string[],
  limit: number,
): DraftPage[] {
  const eligible = new Set(eligibleSliceIds);
  const inScopeEntry = (entry: ProposalBacklogEntry) =>
    Boolean(entry.evidence?.sourceSliceIds.some((sliceId) => eligible.has(sliceId))) ||
    entry.evidence?.sourceSliceIds.some((sliceId) => sliceId.startsWith("frontier:"));
  const approved = entries
    .filter((entry) => entry.status === "approved" && inScopeEntry(entry))
    .sort((a, b) => a.id.localeCompare(b.id));
  const capacity = Math.max(0, limit);
  const chosen = approved.slice(0, capacity);
  if (chosen.length >= capacity) return chosen.map(draftFromBacklogEntry);
  const chosenIds = new Set(chosen.map((entry) => entry.id));
  const ready = readyBacklogDrafts(
    entries.filter((entry) => !chosenIds.has(entry.id)),
    eligibleSliceIds,
    capacity - chosen.length,
  );
  return [...chosen.map(draftFromBacklogEntry), ...ready];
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
      const areaKeys = entry.evidence?.areaIds.length
        ? entry.evidence.areaIds
        : (entry.evidence?.sourceSliceIds ?? []);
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
    const areaKeys = entry.evidence?.areaIds.length
      ? entry.evidence.areaIds
      : (entry.evidence?.sourceSliceIds ?? []);
    areaKeys.forEach((areaId) => coveredAreas.add(areaId));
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

export function invalidateBacklogForPageChange(
  entries: readonly ProposalBacklogEntry[],
  page: { id: string; title: string; references: readonly string[]; parent: string | null },
): ProposalBacklogEntry[] {
  const refs = new Set(page.references);
  return entries.map((entry) => {
    const plausible =
      Boolean(findDuplicate({ version: 1 as never, pages: [{
        ...page,
        references: [...page.references],
        slug: page.id,
        path: `${page.id}.mdx`,
        url: `/wiki/${page.id}`,
        type: "module",
        purpose: "",
        provenance: null,
        symbols: [], files: [...page.references], lines: [], capabilities: [],
      }], byFile: {}, bySymbol: {} }, entry.title)) ||
      entry.candidate_references.some((reference) => refs.has(reference.path)) ||
      entry.evidence?.nearbyPageIds.includes(page.id) ||
      (entry.forcedParent !== null && entry.forcedParent === page.parent);
    return plausible ? { ...entry, status: "stale", updatedAt: new Date().toISOString() } : entry;
  });
}

export function invalidateBacklogForAreaChange(
  entries: readonly ProposalBacklogEntry[],
  areaId: string,
): ProposalBacklogEntry[] {
  return entries.map((entry) =>
    entry.evidence?.areaIds.includes(areaId)
      ? { ...entry, status: "stale", updatedAt: new Date().toISOString() }
      : entry,
  );
}
