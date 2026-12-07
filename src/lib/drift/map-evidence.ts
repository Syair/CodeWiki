/**
 * The capture step for Map evidence: one Reference of one Feature, hashed as
 * it reads right now, with the source snapshot the hash was taken from.
 *
 * The Feature map is a second owner of Drift evidence beside the Pages, so the
 * hash comes from the one reading a Page's Reference is hashed by
 * (`hashAnchor`), and nothing else about a Page is read: a Feature's evidence
 * never borrows a linked Page's Freshness anchor.
 *
 * CodeWiki takes the hash, commit, cleanliness and time. A caller can require
 * the source bytes it reviewed before CodeWiki resolves and hashes the Reference.
 */

import { gitCauseText, systemGit, type GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";
import {
  referenceAnchor,
  referenceUnitKey,
  sameReference,
  type ReferenceAnchor,
} from "@/lib/wiki/page/schema";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { Feature, FeatureMap, MapEvidence } from "@/lib/wiki/feature-map/schema";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import {
  readSourceCleanliness,
  uncleanSource,
  type SourceCleanliness,
} from "@/lib/wiki/placement/source-cleanliness";
import { hashAnchor, type AnchorCaptureOptions } from "./capture";

/**
 * The source a capture run reads: HEAD, and what git vouches for there. Read
 * once for every Reference of a run, so one run records one commit.
 */
export type SourceSnapshotReading = {
  /** HEAD as a capture stamps it: the first 12 hex digits. */
  readonly commit: string;
  /** HEAD in full, for a writer that checks HEAD did not move under it. */
  readonly head: string;
  readonly cleanliness: SourceCleanliness;
};

export type SourceSnapshotRead = { ok: true; reading: SourceSnapshotReading } | { ok: false; message: string };

/**
 * Why a capture was refused. Every refusal names the Reference, by its
 * citation unit, in `message`.
 *
 * - `unresolved`: the file is missing, unsafe or too large, or the symbol or
 *   line range is not in it;
 * - `ambiguous`: the symbol names more than one declaration, so there is no
 *   one content to hash.
 */
export type MapEvidenceRefusal = {
  code: "unresolved" | "ambiguous";
  reference: ReferenceAnchor;
  message: string;
};

export type MapEvidenceCaptured = Extract<MapEvidence["capture"], { state: "captured" }>;

/**
 * Read the snapshot a capture run stamps. Unanswered when `cwd` has no commit
 * to name (no repository, an unborn HEAD) or git did not answer: a hash with
 * no commit beside it is not a capture.
 */
export async function readSourceSnapshot(
  cwd: string,
  git: GitPort = systemGit,
): Promise<SourceSnapshotRead> {
  const head = await git.headFullSha(cwd);
  if (!head.ok) {
    return {
      ok: false,
      message:
        `Map evidence is captured against a commit, and HEAD could not be read (${gitCauseText(head.cause)}). ` +
        `Nothing was captured.`,
    };
  }
  return {
    ok: true,
    reading: {
      commit: head.value.slice(0, LABEL_SHA_LENGTH),
      head: head.value,
      cleanliness: await readSourceCleanliness(git, cwd),
    },
  };
}

/**
 * Capture one Reference under `cwd`, the WikiTarget's source root.
 *
 * `clean` speaks for the cited file alone: committed, and unchanged against
 * the snapshot's commit. When git could not list the working tree it is
 * false, since nothing then vouches that the hash is the commit's content.
 */
export async function captureMapEvidence(
  cwd: string,
  reference: ReferenceAnchor,
  reading: SourceSnapshotReading,
  now: Date,
  options: AnchorCaptureOptions = {},
): Promise<{ ok: true; capture: MapEvidenceCaptured } | { ok: false; refusal: MapEvidenceRefusal }> {
  const anchor = referenceAnchor(reference);
  const refused = (code: MapEvidenceRefusal["code"], message: string) =>
    ({ ok: false, refusal: { code, reference: anchor, message } }) as const;

  let hashes: Awaited<ReturnType<typeof hashAnchor>>;
  try {
    hashes = await hashAnchor(cwd, anchor, options);
  } catch (err) {
    return refused(
      "unresolved",
      `${referenceUnitKey(anchor)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (hashes.kind !== "hashed") return refused(hashes.kind, hashes.error);

  return {
    ok: true,
    capture: {
      state: "captured",
      contentHash: hashes.bodyHash,
      snapshot: {
        commit: reading.commit,
        clean: uncleanSource([toPosixPath(anchor.path)], reading.cleanliness) === null,
      },
      capturedAt: now.toISOString(),
    },
  };
}

/** Which of a Feature's evidence a capture run takes. */
export type CaptureSelection =
  /** Every Reference the Feature cites. */
  | "all"
  /** Only the entries that hold no capture. */
  | "uncaptured"
  /** Only the References listed, by citation. */
  | readonly ReferenceAnchor[];

function selected(entry: MapEvidence, selection: CaptureSelection): boolean {
  if (selection === "all") return true;
  if (selection === "uncaptured") return entry.capture.state === "uncaptured";
  return selection.some((reference) => sameReference(reference, entry.reference));
}

/**
 * Capture the evidence of one Feature, and of no other: the returned map is
 * `map` with that Feature's selected entries replaced, and every other entry,
 * in this Feature and in the rest, is the object it was. One refusal captures
 * nothing, so a Feature is never left half verified.
 */
export async function captureFeatureEvidence(
  map: FeatureMap,
  featureId: FeatureId,
  input: { cwd: string; reading: SourceSnapshotReading; now: Date; selection?: CaptureSelection },
): Promise<{ ok: true; map: FeatureMap } | { ok: false; refusals: MapEvidenceRefusal[] }> {
  const selection = input.selection ?? "all";
  const refusals: MapEvidenceRefusal[] = [];
  const features: Feature[] = [];
  for (const feature of map.features) {
    if (feature.featureId !== featureId) {
      features.push(feature);
      continue;
    }
    const evidence: MapEvidence[] = [];
    for (const entry of feature.evidence) {
      if (!selected(entry, selection)) {
        evidence.push(entry);
        continue;
      }
      const captured = await captureMapEvidence(input.cwd, entry.reference, input.reading, input.now);
      if (captured.ok) evidence.push({ reference: entry.reference, capture: captured.capture });
      else refusals.push(captured.refusal);
    }
    features.push({ ...feature, evidence });
  }
  return refusals.length > 0 ? { ok: false, refusals } : { ok: true, map: { ...map, features } };
}
