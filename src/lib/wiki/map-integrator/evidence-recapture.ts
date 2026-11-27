/**
 * Capturing Map evidence again on the Trunk, without a run that judges or
 * corrects the Feature.
 *
 * A capture names the commit it was read at. One taken on a branch that was
 * merged with a merge commit names a commit that is in the Trunk's history
 * only beside its first-parent line, and one taken on a branch squashed away
 * names a commit the history does not hold at all: neither says what the
 * Trunk held. This finds the Features holding such a capture and captures
 * their evidence again at HEAD, which must itself be on the first-parent line.
 *
 * Only what needs no judgement is captured again: a Feature whose every
 * Reference still hashes to what was captured, so the new capture says the
 * same thing at a commit the Trunk holds. A Feature whose content changed
 * since, or that holds an uncaptured entry, is reported and left as it is:
 * capturing it would make Stale evidence read Fresh with nobody having
 * judged the Feature, which is the Feature update's work. A capture already
 * on the line is never rewritten.
 *
 * The write goes through the Map integrator, as every Feature map write does:
 * reviewed first, then applied only against the map revision the review was
 * shown.
 */

import type { GitPort } from "@/lib/git";
import { captureMapEvidence, readSourceSnapshot } from "@/lib/drift/map-evidence";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import { referenceUnitKey } from "@/lib/wiki/page/schema";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { draftOfMap } from "./draft";
import { integrateFeatureMap } from "./integrate";

/** One Feature holding a capture off the Trunk's first-parent line, and what is done with it. */
export type RecaptureFeature = {
  featureId: string;
  name: string;
  /** Its References whose capture names a commit off the line, by citation unit. */
  offTrunk: string[];
} & (
  | { state: "recapture" }
  /** Left as it is: a run must judge it first. */
  | { state: "needs-judgement"; reasons: string[] }
);

export type RecapturePlan = {
  ok: true;
  /** The map revision the plan was read at: what an approval names. */
  revision: FeatureMapRevision;
  /** HEAD, as a capture names it: the commit the evidence is captured at. */
  head: string;
  features: RecaptureFeature[];
};

export type RecaptureRefusal = {
  ok: false;
  code: "forbidden" | "conflict" | "head-off-trunk" | "revision-conflict" | "busy" | "write-refused";
  message: string;
};

export type RecaptureResult =
  | { ok: true; revision: FeatureMapRevision | null; recaptured: string[]; reported: RecaptureFeature[] }
  | RecaptureRefusal;

type Input = { cwd: string; wikiDir: string; authority: CallerAuthority; git?: GitPort };

const refuse = (code: RecaptureRefusal["code"], message: string): RecaptureRefusal => ({ ok: false, code, message });

/** Whether a capture's commit is off the line: in the history only beside it, or not in it at all. */
function isOffTrunk(placed: { class: string } | undefined): boolean {
  return placed?.class === "off-line" || placed?.class === "absent";
}

/** The References of `feature` whose capture names a commit off the line. */
function offTrunkUnits(feature: Feature, placed: ReadonlyMap<string, { class: string }>): string[] {
  return feature.evidence.flatMap((entry) =>
    entry.capture.state === "captured" && isOffTrunk(placed.get(entry.capture.snapshot.commit))
      ? [referenceUnitKey(entry.reference)]
      : [],
  );
}

/**
 * The Features holding a capture off the Trunk's first-parent line, by id: what
 * the Feature map offers to capture again. One placement call for the map.
 */
export async function findOffTrunkFeatures(map: FeatureMap, placement: EvidencePlacement): Promise<string[]> {
  const commits = new Set<string>();
  for (const feature of map.features) {
    for (const { capture } of feature.evidence) if (capture.state === "captured") commits.add(capture.snapshot.commit);
  }
  if (commits.size === 0) return [];
  const placed = await placement.place([...commits]);
  return map.features.filter((feature) => offTrunkUnits(feature, placed).length > 0).map((feature) => feature.featureId);
}

async function readPlan(input: Input): Promise<
  | (RecapturePlan & { map: FeatureMap })
  | RecaptureRefusal
> {
  if (!mayWriteFeatureMap(input.authority)) return refuse("forbidden", FEATURE_MAP_FORBIDDEN);
  const read = await readFeatureMap(input.wikiDir);
  if (read.load.status !== "ok" || read.revision === null) {
    return refuse("conflict", "This wiki has no Feature map that can be read.");
  }
  const { map } = read.load;
  const snapshot = await readSourceSnapshot(input.cwd, input.git);
  if (!snapshot.ok) return refuse("conflict", snapshot.message);
  const { reading } = snapshot;

  const placement: EvidencePlacement = await openEvidencePlacement(
    { cwd: input.cwd, wikiDir: input.wikiDir },
    input.git ? { git: input.git } : {},
  );
  const commits = new Set<string>([reading.head]);
  for (const feature of map.features) {
    for (const { capture } of feature.evidence) if (capture.state === "captured") commits.add(capture.snapshot.commit);
  }
  const placed = await placement.place([...commits]);
  if (placed.get(reading.head)?.class !== "line") {
    return refuse(
      "head-off-trunk",
      `HEAD (${reading.head.slice(0, LABEL_SHA_LENGTH)}) is not on the Trunk's first-parent line, so a capture ` +
        "taken here would be off it too. Check out the Trunk and capture again there. Nothing was captured.",
    );
  }

  const now = new Date();
  const features: RecaptureFeature[] = [];
  for (const feature of map.features) {
    const offTrunk = offTrunkUnits(feature, placed);
    if (offTrunk.length === 0) continue;
    const reasons: string[] = [];
    for (const entry of feature.evidence) {
      const unit = referenceUnitKey(entry.reference);
      if (entry.capture.state === "uncaptured") {
        reasons.push(`${unit} holds no capture.`);
        continue;
      }
      const current = await captureMapEvidence(input.cwd, entry.reference, reading, now);
      if (!current.ok) reasons.push(current.refusal.message);
      else if (current.capture.contentHash !== entry.capture.contentHash) reasons.push(`${unit} changed since it was captured.`);
    }
    const base = { featureId: feature.featureId, name: feature.name, offTrunk };
    features.push(reasons.length === 0 ? { ...base, state: "recapture" } : { ...base, state: "needs-judgement", reasons });
  }
  return { ok: true, revision: read.revision, head: reading.commit, features, map };
}

/** Which Features hold a capture off the Trunk's first-parent line, and what would be done with each. Nothing is written. */
export async function previewEvidenceRecapture(input: Input): Promise<RecapturePlan | RecaptureRefusal> {
  const plan = await readPlan(input);
  if (!plan.ok) return plan;
  return { ok: true, revision: plan.revision, head: plan.head, features: plan.features };
}

/**
 * Capture again, at HEAD, the evidence of every Feature the plan would, only
 * while the map is still the revision the review was shown.
 */
export async function applyEvidenceRecapture(
  input: Input & { seenRevision: string; now?: () => Date },
): Promise<RecaptureResult> {
  const plan = await readPlan(input);
  if (!plan.ok) return plan;
  if (plan.revision !== input.seenRevision) {
    return refuse(
      "revision-conflict",
      "The Feature map changed after this recapture was shown. Nothing was written. Review it again.",
    );
  }
  const recaptured = plan.features.filter((feature) => feature.state === "recapture").map((f) => f.featureId);
  const reported = plan.features.filter((feature) => feature.state === "needs-judgement");
  if (recaptured.length === 0) return { ok: true, revision: plan.revision, recaptured, reported };

  const draft = draftOfMap(plan.map);
  for (const entry of draft.features) {
    if (entry.ref.kind === "existing" && recaptured.includes(entry.ref.featureId)) entry.verify = true;
  }
  const written = await integrateFeatureMap({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    baseRevision: plan.revision,
    draft,
    ...(input.git ? { git: input.git } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (!written.ok) {
    const code = written.code === "forbidden" || written.code === "busy" || written.code === "revision-conflict"
      ? written.code
      : "write-refused";
    return refuse(code, written.message);
  }
  return { ok: true, revision: written.revision, recaptured, reported };
}
