/**
 * The map verdict: each piece of Map evidence judged against the code as it is
 * now, and each Feature judged on its own evidence.
 *
 * The Feature map is a second owner of Drift evidence beside the Pages, so it
 * gets its own verdict and never borrows a Page's: no linked Page's Freshness
 * anchor, Role or roll-up is read here. What it shares with a Page's check is
 * below the verdict: the one rule that compares a captured hash with the
 * Reference as it resolves now ({@link checkReference}), and placement, so a
 * capture taken at a commit this checkout does not have yet is not compared.
 *
 * A Feature is judged on its evidence and on nothing else. A capture names
 * the commit it was read at, never the time the map was written, so writing
 * or verifying one Feature never makes another read Fresh. An entry nobody
 * captured has no hash to compare and reads `uncaptured`, never Fresh.
 *
 * Nothing here asks an Agent anything, and nothing is written.
 */

import type { Feature, FeatureMap, MapEvidence } from "@/lib/wiki/feature-map/schema";
import type { EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import type { Reference, ReferenceAnchor } from "@/lib/wiki/page/schema";
import { createFileCache } from "@/lib/code/read-source";
import type { SymbolResolver } from "@/lib/code/symbol-index";
import { awaitWithAbort, mapBounded } from "@/lib/util/async";
import { COMPARED, checkReference, createSweepResolver, type FileCache, type RefPlacement } from "./check";
import type { RefStatus } from "./classify";
import {
  featureEvidenceState,
  type MapEvidenceVerdict,
  type MapVerdicts,
} from "./map-verdict-model";


/** What judging needs: the source root, and a placement the caller opened for its request. */
export type MapVerdictScope = {
  cwd: string;
  placement: EvidencePlacement;
  resolver?: SymbolResolver;
  files?: FileCache;
};

const UNCAPTURED_REASON =
  "CodeWiki has not captured this evidence, so it cannot tell whether the code still matches.";

const short = (commit: string) => commit.slice(0, LABEL_SHA_LENGTH);

/**
 * The Reference a capture is compared as: its anchor with the captured hash
 * as its body hash. A Map capture keeps no signature hash, so a changed symbol
 * is Stale without saying whether its signature held.
 */
function comparedReference(reference: ReferenceAnchor, contentHash: string): Reference {
  return { ...reference, body_hash: contentHash } as Reference;
}

/** Fresh and Stale say so against the capture's own commit; Broken and Unknown keep the rule's reason. */
function mapReason(status: RefStatus, reason: string, commit: string): string {
  if (status === "fresh") return `Matches the hash captured at commit ${short(commit)}.`;
  if (status === "stale") return `Changed since it was captured at commit ${short(commit)}.`;
  return reason;
}

async function judgeEntry(
  entry: Pick<MapEvidence, "reference" | "capture">,
  placed: ReadonlyMap<string, { class: string }>,
  scope: Required<Pick<MapVerdictScope, "cwd" | "resolver" | "files">>,
): Promise<MapEvidenceVerdict> {
  const { reference, capture } = entry;
  if (capture.state === "uncaptured") {
    return { reference, status: "uncaptured", reason: capture.reason ?? UNCAPTURED_REASON };
  }
  const { commit } = capture.snapshot;
  // The capture's commit is its Evidence commit: newer than HEAD, the working
  // tree predates the code it was read from, and a comparison would report
  // the checkout's age as drift.
  const refPlacement: RefPlacement =
    placed.get(commit)?.class === "newer"
      ? { newer: { cause: "checkout-behind", value: "evidence", commit } }
      : COMPARED;
  // No git baseline: the captured hash is the evidence, as for any hashed Reference.
  const drift = await checkReference(
    comparedReference(reference, capture.contentHash),
    null,
    scope.cwd,
    scope.resolver,
    refPlacement,
    scope.files,
  );
  return {
    reference,
    status: drift.status,
    reason: mapReason(drift.status, drift.reason, commit),
    ...(drift.notCompared ? { notCompared: drift.notCompared } : {}),
  };
}

/** Every commit `entries` were captured at, placed in one call. */
async function placeCaptures(
  entries: Iterable<Pick<MapEvidence, "capture">>,
  placement: EvidencePlacement,
): Promise<ReadonlyMap<string, { class: string }>> {
  const commits = new Set<string>();
  for (const { capture } of entries) {
    if (capture.state === "captured") commits.add(capture.snapshot.commit);
  }
  return commits.size > 0 ? placement.place([...commits]) : new Map();
}

const sharedScope = (scope: MapVerdictScope) => ({
  cwd: scope.cwd,
  resolver: scope.resolver ?? createSweepResolver(),
  files: scope.files ?? createFileCache(),
});

/**
 * Judge `entries`, captures taken in the one checkout under `scope.cwd`, in
 * their order: one placement call and one read and parse per cited file for
 * them all. Evidence other than a Feature's, such as a Workspace
 * Connection's, is judged by the same rule through here.
 */
export async function judgeEvidence(
  entries: readonly Pick<MapEvidence, "reference" | "capture">[],
  scope: MapVerdictScope & { signal?: AbortSignal },
): Promise<MapEvidenceVerdict[]> {
  const { signal } = scope;
  signal?.throwIfAborted();
  const placed = await awaitWithAbort(placeCaptures(entries, scope.placement), signal);
  const shared = sharedScope(scope);
  if (!signal) return Promise.all(entries.map((entry) => judgeEntry(entry, placed, shared)));
  const verdicts = await mapBounded(entries, 1, (entry) => awaitWithAbort(judgeEntry(entry, placed, shared), signal), { signal });
  signal.throwIfAborted();
  return verdicts;
}

/**
 * Judge `features` against the code under `scope.cwd`. One file read and one
 * parse per cited file, shared across every Feature judged together; each
 * Feature's verdict still reads its own evidence only.
 */
export async function judgeFeatures(
  features: readonly Feature[],
  scope: MapVerdictScope,
): Promise<MapVerdicts> {
  const placed = await placeCaptures(
    features.flatMap((feature) => feature.evidence),
    scope.placement,
  );
  const shared = sharedScope(scope);
  const judged = await Promise.all(
    features.map(async (feature) => {
      const evidence = await Promise.all(feature.evidence.map((entry) => judgeEntry(entry, placed, shared)));
      return [feature.featureId, { state: featureEvidenceState(evidence), evidence }] as const;
    }),
  );
  return Object.fromEntries(judged) as MapVerdicts;
}

/** Judge every Feature of `map`. */
export function judgeMap(map: FeatureMap, scope: MapVerdictScope): Promise<MapVerdicts> {
  return judgeFeatures(map.features, scope);
}
