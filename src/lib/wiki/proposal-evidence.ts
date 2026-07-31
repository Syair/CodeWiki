import { createHash } from "node:crypto";
import type { CandidateReference } from "./outline-schema";
import type { RoutingMap } from "./routing-map";
import type { ScoutResult, ScoutHandoff } from "./scout-run";
import { findDuplicate } from "./expand";
import { handoffIdentity } from "./merge-plan";

export type HandoffEvidence = {
  key: string;
  kind: ScoutHandoff["kind"];
  emitters: string[];
  consumers: string[];
};

export type NoveltyMatch = {
  pageId: string;
  title: string;
  score: number;
  reason: "title" | "source-overlap";
};

export type ProposalEvidence = {
  sourceSliceIds: string[];
  targetFiles: string[];
  nearbyPageIds: string[];
  areaIds: string[];
  handoffs: HandoffEvidence[];
  evidenceHash: string;
  noveltyMatches: NoveltyMatch[];
};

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

export function noveltyMatches(input: {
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
    evidenceHash: createHash("sha256").update(evidencePayload, "utf8").digest("hex"),
    noveltyMatches: noveltyMatches({
      title: input.title,
      candidateReferences: input.candidateReferences,
      map: input.map,
    }),
  };
}
