/**
 * Live Coverage residue (COD-185).
 *
 * Residue is a read-only explanation of the current Gap list. It is deliberately
 * not a Coverage input and never writes a cache: every request rebuilds the
 * current slices, hashes their scoped evidence, and reads the operational stores.
 */

import { buildCoverageGraph, type CoverageGraph } from "./coverage";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getPlanningDecisions } from "@/lib/projects/registry";
import {
  activeDecisionFor,
  type PlanningDecision,
} from "./planning-decisions";
import {
  readProposalBacklog,
  type ProposalBacklogEntry,
} from "./proposal-backlog";
import {
  readSliceExhaustion,
  type ExhaustedSliceEntry,
} from "./slice-exhaustion";
import {
  buildPlanningSlices,
  type PlanningSlice,
} from "./planning-slices";
import { hashSliceFiles } from "./scout-cache";
import { scoutEvidenceHashForSlice } from "./scout-run";

export const PLANNING_RESIDUE_REASONS = [
  "hidden-by-decision",
  "exhausted",
  "awaiting-planning",
] as const;

export type PlanningResidueReason = (typeof PLANNING_RESIDUE_REASONS)[number];

export type PlanningResidueItem = {
  path: string;
  reason: PlanningResidueReason;
};

export type PlanningResidueCounts = Record<PlanningResidueReason, number>;

export type PlanningResidueReport = {
  coverage: {
    files: number;
    documented: number;
    mapped: number;
    unmapped: number;
    nonDocumented: number;
  };
  counts: PlanningResidueCounts;
  items: PlanningResidueItem[];
};

export type ResidueClassificationInput = {
  gapPaths: readonly string[];
  sliceIdsByGap: ReadonlyMap<string, readonly string[]>;
  exhaustedSliceIds: ReadonlySet<string>;
  /** Current proposals that are not all hidden by active decisions. */
  currentProposalPaths?: ReadonlySet<string>;
  /** Current proposals for which every proposal has an active decision. */
  hiddenByDecisionPaths?: ReadonlySet<string>;
};

/**
 * Deterministic classification contract. A current proposal that is still
 * actionable keeps a gap in `awaiting-planning`, even if its source slice has
 * an old no-yield observation. A decision-hidden proposal is more specific and
 * wins over exhaustion.
 */
export function classifyPlanningResidue(
  input: ResidueClassificationInput,
): PlanningResidueItem[] {
  const hidden = input.hiddenByDecisionPaths ?? new Set<string>();
  const currentProposals = input.currentProposalPaths ?? new Set<string>();
  const paths = [...new Set(input.gapPaths)].sort((a, b) => a.localeCompare(b));
  return paths.map((path) => {
    if (hidden.has(path)) return { path, reason: "hidden-by-decision" };
    if (currentProposals.has(path)) return { path, reason: "awaiting-planning" };
    const sliceIds = [...new Set(input.sliceIdsByGap.get(path) ?? [])];
    if (sliceIds.length > 0 && sliceIds.every((sliceId) => input.exhaustedSliceIds.has(sliceId))) {
      return { path, reason: "exhausted" };
    }
    return { path, reason: "awaiting-planning" };
  });
}

function countsFor(items: readonly PlanningResidueItem[]): PlanningResidueCounts {
  const counts: PlanningResidueCounts = {
    "hidden-by-decision": 0,
    exhausted: 0,
    "awaiting-planning": 0,
  };
  for (const item of items) counts[item.reason] += 1;
  return counts;
}

export function buildPlanningResidueReport(input: {
  graph: CoverageGraph;
  items: readonly PlanningResidueItem[];
}): PlanningResidueReport {
  const { totals } = input.graph.report;
  const items = [...input.items].sort((a, b) => a.path.localeCompare(b.path));
  return {
    coverage: {
      ...totals,
      nonDocumented: totals.mapped + totals.unmapped,
    },
    counts: countsFor(items),
    items,
  };
}

async function currentEvidenceHashes(
  cwd: string,
  slices: readonly PlanningSlice[],
  hashSlice: (slice: PlanningSlice, cwd: string) => Promise<string>,
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  let cursor = 0;
  const width = Math.min(8, Math.max(1, slices.length));
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= slices.length) return;
      const slice = slices[index];
      try {
        hashes.set(slice.id, await hashSlice(slice, cwd));
      } catch {
        // A read/hash failure leaves the slice live and explainable as waiting.
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return hashes;
}

function currentExhaustedSliceIds(
  entries: readonly ExhaustedSliceEntry[],
  currentHashes: ReadonlyMap<string, string>,
): Set<string> {
  const exhausted = new Set<string>();
  for (const entry of entries) {
    if (currentHashes.get(entry.sliceId) === entry.evidenceHash) exhausted.add(entry.sliceId);
  }
  return exhausted;
}

type SourceHashSnapshot = ReadonlyMap<string, string> | null;

async function hashBacklogSourceFiles(
  cwd: string,
  files: readonly string[],
): Promise<Record<string, string>> {
  return hashSliceFiles(files, (path) => readFile(join(cwd, path), "utf8"));
}

function isCurrentProposal(
  entry: ProposalBacklogEntry,
  path: string,
  slicesById: ReadonlyMap<string, PlanningSlice>,
  currentHashes: ReadonlyMap<string, string>,
  sourceHashes: SourceHashSnapshot,
): boolean {
  if (!entry.evidence?.targetFiles.includes(path)) return false;
  const sourceSliceIds = entry.evidence.sourceSliceIds;
  if (sourceSliceIds.length === 0 || sourceHashes === null) return false;
  const sourceFiles = [...new Set(entry.sourceFiles)].sort();
  if (
    sourceFiles.length === 0 ||
    Object.keys(entry.sourceHashes).length !== sourceFiles.length ||
    !sourceFiles.every((sourceFile) =>
      sourceHashes.get(sourceFile) !== undefined &&
      entry.sourceHashes[sourceFile] === sourceHashes.get(sourceFile),
    )
  ) {
    return false;
  }
  return sourceSliceIds.every((sliceId) => {
    const slice = slicesById.get(sliceId);
    if (!slice) {
      // Frontier Flow slices are synthesized after repository slice planning
      // and cannot be rebuilt from buildPlanningSlices. Current source hashes
      // are the durable freshness boundary for those entries; fail open when
      // the frontier record is otherwise intact.
      return sliceId.startsWith("frontier:");
    }
    const current = currentHashes.get(sliceId);
    return current !== undefined && entry.sliceEvidenceHashes[sliceId] === current;
  });
}

function decisionHiddenPaths(input: {
  graph: CoverageGraph;
  backlog: readonly ProposalBacklogEntry[];
  decisions: readonly PlanningDecision[];
  gapPaths: ReadonlySet<string>;
  slicesById: ReadonlyMap<string, PlanningSlice>;
  currentHashes: ReadonlyMap<string, string>;
  sourceHashes: SourceHashSnapshot;
}): { currentProposalPaths: Set<string>; hiddenByDecisionPaths: Set<string> } {
  const proposalsByPath = new Map<string, ProposalBacklogEntry[]>();
  for (const entry of input.backlog) {
    for (const path of entry.evidence?.targetFiles ?? []) {
      if (!input.gapPaths.has(path)) continue;
      if (!isCurrentProposal(
        entry,
        path,
        input.slicesById,
        input.currentHashes,
        input.sourceHashes,
      )) continue;
      (proposalsByPath.get(path) ?? proposalsByPath.set(path, []).get(path)!).push(entry);
    }
  }
  const currentProposalPaths = new Set(proposalsByPath.keys());
  const hiddenByDecisionPaths = new Set<string>();
  for (const [path, entries] of proposalsByPath) {
    if (
      entries.length > 0 &&
      entries.every((entry) => {
        const decision = activeDecisionFor(input.decisions, entry, input.graph.map);
        return decision?.reason === "duplicate" || decision?.reason === "defer" || decision?.reason === "not-useful";
      })
    ) {
      hiddenByDecisionPaths.add(path);
    }
  }
  return { currentProposalPaths, hiddenByDecisionPaths };
}

export type PlanningResidueDeps = {
  buildCoverageGraph: typeof buildCoverageGraph;
  readBacklog: typeof readProposalBacklog;
  readExhaustion: typeof readSliceExhaustion;
  loadDecisions: typeof getPlanningDecisions;
  hashSlice: typeof scoutEvidenceHashForSlice;
  hashSourceFiles?: (
    cwd: string,
    files: readonly string[],
  ) => Promise<Record<string, string>>;
};

const defaultDeps: PlanningResidueDeps = {
  buildCoverageGraph,
  readBacklog: readProposalBacklog,
  readExhaustion: readSliceExhaustion,
  loadDecisions: getPlanningDecisions,
  hashSlice: scoutEvidenceHashForSlice,
  hashSourceFiles: hashBacklogSourceFiles,
};

/** Compute the current residue without writing any artifact. */
export async function inspectPlanningResidue(
  input: { cwd: string; wikiDir: string },
  deps: PlanningResidueDeps = defaultDeps,
): Promise<PlanningResidueReport> {
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const slices = buildPlanningSlices({
    gaps: graph.report.gaps,
    edges: graph.edges,
    areas: graph.report.areas,
    map: graph.map,
  });
  const [backlog, exhaustion, decisions, hashes] = await Promise.all([
    deps.readBacklog(input.wikiDir),
    deps.readExhaustion(input.wikiDir),
    deps.loadDecisions(input.cwd),
    currentEvidenceHashes(input.cwd, slices, deps.hashSlice),
  ]);
  const backlogSourceFiles = [...new Set(backlog.flatMap((entry) => entry.sourceFiles))].sort();
  let sourceHashes: SourceHashSnapshot = new Map<string, string>();
  if (backlogSourceFiles.length > 0) {
    try {
      sourceHashes = new Map(
        Object.entries(
          await (deps.hashSourceFiles ?? hashBacklogSourceFiles)(input.cwd, backlogSourceFiles),
        ),
      );
    } catch {
      // A source read/hash failure must never make a proposal look hidden or
      // make a no-yield slice look exhausted. Treat the live report as waiting.
      sourceHashes = null;
    }
  }
  const slicesById = new Map(slices.map((slice) => [slice.id, slice]));
  const sliceIdsByGap = new Map<string, string[]>();
  for (const slice of slices) {
    for (const path of slice.seedGaps) {
      (sliceIdsByGap.get(path) ?? sliceIdsByGap.set(path, []).get(path)!).push(slice.id);
    }
  }
  const gapPaths = new Set(graph.report.gaps.map((gap) => gap.path));
  const proposalPaths = decisionHiddenPaths({
    graph,
    backlog,
    decisions,
    gapPaths,
    slicesById,
    currentHashes: hashes,
    sourceHashes,
  });
  const items = classifyPlanningResidue({
    gapPaths: [...gapPaths],
    sliceIdsByGap,
    exhaustedSliceIds:
      sourceHashes === null
        ? new Set<string>()
        : currentExhaustedSliceIds(exhaustion.entries, hashes),
    currentProposalPaths: proposalPaths.currentProposalPaths,
    hiddenByDecisionPaths: proposalPaths.hiddenByDecisionPaths,
  });
  return buildPlanningResidueReport({ graph, items });
}
