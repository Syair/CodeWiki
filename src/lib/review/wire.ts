/**
 * The /api/review HTTP contract. Types only, zero runtime imports, so the
 * workbench can import it without pulling server modules.
 */

import type { SourceWindow } from "@/lib/source/window";
import type { CitationStatus, ReviewFileDiff, WikiPageContext } from "./context";
import type { ReviewAgentRun, ReviewAnswer, ReviewEvidenceRef, ReviewExplanation, ReviewTurn } from "./explain";
import type { ReviewCandidate, ReviewDiscovery } from "./types";

export type ReviewPayload = Omit<ReviewDiscovery, "candidates"> & {
  /** The session every later request names; the snapshot inside it never moves. */
  session: string;
  candidates: ReviewCandidate[];
};

export type ReviewRefs = {
  current: string | null;
  branches: string[];
  /** The base a branch review defaults to. */
  defaultBase: string | null;
  recent: { sha: string; subject: string }[];
};

export type ReviewSourceWire = SourceWindow & { side: "before" | "head"; linesHtml: string[] | null };

export type ReviewDiffWire = ReviewFileDiff;

export type ReviewWikiWire = { candidate: string; pages: WikiPageContext[] };

export type { CitationStatus, ReviewAgentRun, ReviewAnswer, ReviewEvidenceRef, ReviewExplanation, ReviewTurn };
