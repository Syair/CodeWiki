import { sha256Hex } from "@/lib/util/hash";
import type { RepoFileReader } from "@/lib/util/repo-file";
import { roleOf } from "@/lib/wiki/page/schema";
import { computeScoutEvidenceHash, hashSliceFiles } from "./scout-cache";
import type { CandidateReference } from "@/lib/wiki/generation/generation-evidence";
import type { RoutingMap } from "@/lib/wiki/store/routing-map";
import { findDuplicate } from "@/lib/wiki/search/expand";
import { handoffIdentity } from "./merge-plan";
import type { HandoffEvidence, NoveltyMatch, ProposalEvidence } from "./planning-contract";
import type { ScoutResult } from "./scout-schema";

function sourceOverlapMatches(
  refs: readonly CandidateReference[],
  map: RoutingMap,
): NoveltyMatch[] {
  const files = new Set(refs.map((ref) => ref.path));
  if (files.size === 0) return [];
  return map.pages
    .map((page) => {
      let shared = 0;
      for (const path of page.references) if (files.has(path)) shared++;
      const score = shared / files.size;
      return { pageId: page.id, title: page.title, score, reason: "source-overlap" as const };
    })
    .filter((match) => match.score >= 0.5)
    .sort((a, b) => b.score - a.score || a.pageId.localeCompare(b.pageId));
}

function noveltyMatches(input: {
  title: string;
  candidateReferences: readonly CandidateReference[];
  map: RoutingMap;
}): NoveltyMatch[] {
  const duplicate = findDuplicate(input.map, input.title);
  const titleMatch = duplicate
    ? [
        {
          pageId: duplicate.entry.id,
          title: duplicate.entry.title,
          score: duplicate.score,
          reason: "title" as const,
        },
      ]
    : [];
  const seen = new Set(titleMatch.map((match) => `${match.pageId}:${match.reason}`));
  return [...titleMatch, ...sourceOverlapMatches(input.candidateReferences, input.map)].filter(
    (match) => {
      const key = `${match.pageId}:${match.reason}`;
      if (seen.has(key) && match.reason !== "title") return false;
      seen.add(key);
      return true;
    },
  );
}

export function aggregateProposalEvidence(input: {
  sourceCandidateIds: readonly string[];
  sourceHandoffKeys: readonly string[];
  scouts: readonly ScoutResult[];
  joinableHandoffs: readonly HandoffEvidence[];
  title: string;
  candidateReferences: readonly CandidateReference[];
  map: RoutingMap;
}): ProposalEvidence {
  const wantedCandidates = new Set(input.sourceCandidateIds);
  const wantedHandoffs = new Set(input.sourceHandoffKeys);
  const sourceScouts = input.scouts.filter((scout) =>
    scout.candidates.some((candidate) => wantedCandidates.has(candidate.candidateId)),
  );
  const sourceCandidates = sourceScouts.flatMap((scout) =>
    scout.candidates.filter((candidate) => wantedCandidates.has(candidate.candidateId)),
  );
  const evidencePayload = JSON.stringify({
    scouts: sourceScouts.map((scout) => scout.evidenceHash).sort(),
    candidates: [...wantedCandidates].sort(),
    handoffs: [...wantedHandoffs].sort(),
  });
  return {
    sourceSliceIds: [...new Set(sourceScouts.map((scout) => scout.sliceId))].sort(),
    targetFiles: [...new Set(sourceCandidates.flatMap((candidate) => candidate.seed_gaps_addressed))].sort(),
    nearbyPageIds: [...new Set(sourceScouts.flatMap((scout) => scout.nearbyPages.map((page) => page.id)))].sort(),
    areaIds: [...new Set(sourceScouts.flatMap((scout) => scout.areaIds))].sort(),
    handoffs: input.joinableHandoffs.filter((handoff) =>
      wantedHandoffs.has(handoffIdentity(handoff.kind, handoff.key)),
    ),
    evidenceHash: sha256Hex(evidencePayload),
    noveltyMatches: noveltyMatches({
      title: input.title,
      candidateReferences: input.candidateReferences,
      map: input.map,
    }),
  };
}

/**
 * Evidence for a Discovery proposal, which no scout produced: its own cited
 * files stand in for a slice. `evidenceHash` is therefore a different formula
 * from {@link aggregateProposalEvidence}'s — the content of the cited files and
 * the Planning Brief the pass read, not scout hashes — but it plays the same
 * role: a durable decision deferred against one hash holds until the evidence
 * behind the proposal changes (`planning-decisions`).
 */
export async function discoveryProposalEvidence(input: {
  title: string;
  candidateReferences: readonly CandidateReference[];
  map: RoutingMap;
  planningBrief: string;
  readSource: RepoFileReader;
}): Promise<ProposalEvidence> {
  const targetFiles = [...new Set(input.candidateReferences.map((ref) => ref.path))].sort();
  const matches = noveltyMatches({
    title: input.title,
    candidateReferences: input.candidateReferences,
    map: input.map,
  });
  const fileHashes = await hashSliceFiles(targetFiles, input.readSource);
  return {
    sourceSliceIds: ["discovery"],
    targetFiles,
    nearbyPageIds: [...new Set(matches.map((match) => match.pageId))].sort(),
    areaIds: input.map.pages
      .filter(
        (entry) =>
          roleOf(entry) === "area" &&
          entry.references.some((path) => targetFiles.includes(path)),
      )
      .map((entry) => entry.id)
      .sort(),
    handoffs: [],
    evidenceHash: computeScoutEvidenceHash({
      fileHashes,
      areaContext: input.planningBrief,
      nearbyPages: [],
    }),
    noveltyMatches: matches,
  };
}
