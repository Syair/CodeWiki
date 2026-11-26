"use client";

import { createContext, useContext } from "react";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import {
  countVerdicts,
  type FeatureEvidenceVerdict,
  type MapEvidenceStatus,
  type MapVerdicts,
} from "@/lib/drift/map-verdict-model";
import { STATE_BADGE, STATE_DOT } from "@/components/wiki/vocab";

/**
 * Every Feature's map verdict, judged once by the server for the request.
 * Read through context because every level of the map shows it, and each
 * level is opened in place: threading it through each would make every card
 * of every level a prop for it.
 */
export const MapVerdictsContext = createContext<Partial<MapVerdicts>>({});

export function useFeatureVerdict(featureId: FeatureId): FeatureEvidenceVerdict | null {
  return useContext(MapVerdictsContext)[featureId] ?? null;
}

export function useVerdictCounts(featureIds: readonly FeatureId[]) {
  return countVerdicts(featureIds, useContext(MapVerdictsContext));
}

/** The word of each state, said the same on every level. */
export const EVIDENCE_WORD: Record<MapEvidenceStatus, string> = {
  fresh: "Fresh",
  stale: "Stale",
  broken: "Broken",
  unknown: "Unknown",
  uncaptured: "Not captured",
};

/** What each state means for a Feature's own evidence: tooltips and the screen-reader text. */
export const EVIDENCE_MEANING: Record<MapEvidenceStatus, string> = {
  fresh: "The code this Feature cites matches what was captured.",
  stale: "Code this Feature cites changed since it was captured.",
  broken: "Code this Feature cites no longer resolves.",
  unknown: "Some of this Feature's evidence cannot be compared here.",
  uncaptured: "CodeWiki has not captured this Feature's evidence.",
};

const DOT: Record<MapEvidenceStatus, string> = { ...STATE_DOT, uncaptured: "border border-muted-foreground/60" };
const BADGE: Record<MapEvidenceStatus, string> = { ...STATE_BADGE, uncaptured: "bg-muted text-muted-foreground" };

/** A dot and a word: how a Feature's own evidence reads, on a card or a row. */
export function EvidenceMark({ state }: { state: MapEvidenceStatus }) {
  return (
    <span className="flex items-center gap-1" data-evidence-state={state} title={EVIDENCE_MEANING[state]}>
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${DOT[state]}`} />
      <span>
        <span className="sr-only">Evidence: </span>
        {EVIDENCE_WORD[state]}
      </span>
    </span>
  );
}

const LOUDEST_FIRST: readonly MapEvidenceStatus[] = ["broken", "stale", "unknown", "uncaptured", "fresh"];

/**
 * How the evidence of a group's Features reads: a count for each state any of
 * them is in, loudest first. Counts Features, never pieces of evidence, so it
 * adds up to the group's Feature count.
 */
export function EvidenceCounts({ featureIds }: { featureIds: readonly FeatureId[] }) {
  const counts = useVerdictCounts(featureIds);
  const shown = LOUDEST_FIRST.filter((state) => counts[state] > 0);
  if (shown.length === 0) return null;
  return (
    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1" data-evidence-counts>
      <span className="sr-only">Evidence of its Features:</span>
      {shown.map((state) => (
        <span key={state} className="flex items-center gap-1" data-evidence-state={state}>
          <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${DOT[state]}`} />
          {counts[state]} {EVIDENCE_WORD[state]}
        </span>
      ))}
    </span>
  );
}

/** A pill: how one piece of evidence, or one Feature's, reads. */
export function EvidencePill({ state }: { state: MapEvidenceStatus }) {
  return (
    <span
      data-evidence-state={state}
      className={`shrink-0 rounded px-1.5 py-px text-[11px] font-medium ${BADGE[state]}`}
    >
      {EVIDENCE_WORD[state]}
    </span>
  );
}
