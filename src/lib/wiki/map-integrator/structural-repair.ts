/**
 * The structural repair of a Feature: a change to its References, or its
 * retirement, that no Feature update can make.
 *
 * A Broken Reference needs a person. Nothing here reconnects it to a symbol
 * with a similar name: the reader chooses the repair, reads it as a diff, and
 * approves it. A line range can still resolve after its code has moved.
 *
 * - `replace`: the reader may redirect any line range, or a Broken file or
 *   symbol. The new Reference must resolve.
 * - `remove`: the Broken Reference is dropped, when the Feature keeps another.
 *   A Feature is asserted only on evidence, so its last one is never removed:
 *   retiring is the repair then.
 * - `retire`: the Feature reads Broken and the behaviour is gone from the product. The Feature leaves the
 *   map, and its id stays in `retiredFeatures`, with the Features that took its
 *   place, so an old link says where it went.
 *
 * - `add`: a Reference the reader names joins the Feature's evidence. It is
 *   for a Feature whose behaviour grew into code it does not cite, which a
 *   Feature update can only report: an update changes text, never References.
 *   The new Reference must resolve. A Stale Reference beside it stays Stale
 *   until a Feature update judges it, so adding never makes a Feature Fresh
 *   that nobody judged.
 *
 * Every repair goes through the Map integrator against the map revision the
 * review was shown, and verifies no Feature: a Reference the repair adds is
 * captured, and every other capture, of this Feature or another, is kept byte
 * for byte. No Agent is called.
 */

import { judgeFeatures } from "@/lib/drift/map-verdict";
import type { MapEvidenceVerdict } from "@/lib/drift/map-verdict-model";
import type { GitPort } from "@/lib/git";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import type { Feature, FeatureMap, SourceSnapshot } from "@/lib/wiki/feature-map/schema";
import {
  referenceOfUnitKey,
  referenceUnitKey,
  sameReference,
  type ReferenceAnchor,
} from "@/lib/wiki/page/schema";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { diffFeatureMap, type FeatureChange } from "./diff";
import { draftOfMap, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap, previewFeatureMapWrite } from "./integrate";

/** What the reader chose. References travel as citation units (`path#symbol`). */
export type StructuralRepair =
  | { kind: "add"; reference: string }
  | { kind: "replace"; reference: string; with: string }
  | { kind: "remove"; reference: string }
  | { kind: "retire"; successors: string[] };

export type StructuralRepairRefusal = {
  ok: false;
  code:
    | "forbidden"
    | "not-found"
    /** A repair of a Broken Reference on a Feature whose evidence does not read Broken, or the map cannot be read. */
    | "conflict"
    /** The repair asks for something this Feature cannot take. */
    | "invalid"
    /** It would remove the Feature's last Reference. */
    | "last-reference"
    | "revision-conflict"
    | "busy";
  message: string;
};

export type StructuralRepairPreview = {
  ok: true;
  /** The map revision the review is shown against; the approval names it. */
  revision: FeatureMapRevision;
  /** Every Feature the repair changes, as the review shows it. */
  changes: FeatureChange[];
  /** The snapshot of the new Reference, captured in memory during review. */
  capture?: SourceSnapshot;
};

export type StructuralRepairResult =
  | { ok: true; revision: FeatureMapRevision; captured: number }
  | StructuralRepairRefusal;

type RepairInput = {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  featureId: string;
  repair: StructuralRepair;
  git?: GitPort;
};

type Resolved = {
  map: FeatureMap;
  revision: FeatureMapRevision;
  feature: Feature;
  evidence: MapEvidenceVerdict[];
};

const refuse = (code: StructuralRepairRefusal["code"], message: string): StructuralRepairRefusal => ({
  ok: false,
  code,
  message,
});

/** A line number can still resolve while pointing at different code. */
function replacesRange(repair: StructuralRepair): boolean {
  return repair.kind === "replace" && parseRepairReference(repair.reference)?.kind === "lines";
}

/**
 * The Feature to repair, read now and judged now. A repair of a Broken
 * Reference is offered only while the Feature's evidence reads Broken.
 */
async function resolve(input: RepairInput): Promise<({ ok: true } & Resolved) | StructuralRepairRefusal> {
  if (!mayWriteFeatureMap(input.authority)) return refuse("forbidden", FEATURE_MAP_FORBIDDEN);
  const read = await readFeatureMap(input.wikiDir);
  if (read.load.status !== "ok" || read.revision === null) {
    return refuse("conflict", "This wiki has no Feature map that can be read.");
  }
  const { map } = read.load;
  const feature = findFeature(map, input.featureId as FeatureId);
  if (!feature) return refuse("not-found", `The Feature map holds no Feature ${input.featureId}.`);
  const placement = await openEvidencePlacement(
    { cwd: input.cwd, wikiDir: input.wikiDir },
    input.git ? { git: input.git } : {},
  );
  const verdict = (await judgeFeatures([feature], { cwd: input.cwd, placement }))[feature.featureId]!;
  if (input.repair.kind !== "add" && !replacesRange(input.repair) && verdict.state !== "broken") {
    return refuse(
      "conflict",
      `No Reference of "${feature.name}" reads Broken now. Only line ranges can be replaced while they resolve. ` +
        `Reload the Feature to see how its evidence reads.`,
    );
  }
  return { ok: true, map, revision: read.revision, feature, evidence: verdict.evidence };
}

/** A Reference as a reader types it: forward slashes, no leading `./`, no spaces around it. */
export function parseRepairReference(typed: string): ReferenceAnchor | null {
  const unit = typed.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (unit.length === 0 || unit.startsWith("#")) return null;
  const anchor = referenceOfUnitKey(unit);
  if (anchor.kind === "symbol" && anchor.symbol.trim().length === 0) return null;
  return anchor;
}

/**
 * The draft a repair writes: the map as it is, with this one change. Pure, so
 * the checks a repair makes before the integrator's are tested on their own.
 */
export function repairDraft(
  map: FeatureMap,
  feature: Feature,
  evidence: readonly MapEvidenceVerdict[],
  repair: StructuralRepair,
): { ok: true; draft: FeatureMapDraft } | StructuralRepairRefusal {
  const draft = draftOfMap(map);
  const index = map.features.findIndex((entry) => entry.featureId === feature.featureId);
  const own = draft.features[index]!;

  if (repair.kind === "add") {
    const added = parseRepairReference(repair.reference);
    if (!added) return refuse("invalid", "Name the Reference to add as path#symbol, path#L10-20 or a file path.");
    if (own.evidence.some((anchor) => sameReference(anchor, added))) {
      return refuse("invalid", `"${feature.name}" already cites ${referenceUnitKey(added)}.`);
    }
    own.evidence.push(added);
    return { ok: true, draft };
  }

  if (repair.kind === "retire") {
    const successors = [...new Set(repair.successors)];
    for (const successor of successors) {
      if (successor === feature.featureId) return refuse("invalid", "A retired Feature cannot take its own place.");
      if (!findFeature(map, successor as FeatureId)) {
        return refuse("invalid", `The Feature map holds no Feature ${successor} to take the place of "${feature.name}".`);
      }
    }
    draft.features.splice(index, 1);
    draft.removedFeatures.push(feature.featureId);
    for (const entry of draft.features) {
      if (entry.ref.kind === "existing" && successors.includes(entry.ref.featureId)) {
        entry.replaces.push(feature.featureId);
      }
    }
    return { ok: true, draft };
  }

  const target = parseRepairReference(repair.reference);
  const at = target ? feature.evidence.findIndex((entry) => sameReference(entry.reference, target)) : -1;
  if (!target || at === -1) {
    return refuse("invalid", `"${feature.name}" cites no Reference ${repair.reference}.`);
  }
  const replacingRange = repair.kind === "replace" && feature.evidence[at]!.reference.kind === "lines";
  if (evidence[at]?.status !== "broken" && !replacingRange) {
    return refuse(
      "invalid",
      `${referenceUnitKey(target)} does not read Broken. ` + (repair.kind === "remove"
        ? "Only a Broken Reference can be removed."
        : "Only line ranges can be replaced while they resolve."),
    );
  }

  if (repair.kind === "remove") {
    if (feature.evidence.length === 1) {
      return refuse(
        "last-reference",
        `${referenceUnitKey(target)} is the only Reference of "${feature.name}", and a Feature is asserted only ` +
          `on evidence. Replace it with a Reference that shows the Feature, or retire the Feature.`,
      );
    }
    own.evidence.splice(at, 1);
    return { ok: true, draft };
  }

  const replacement = parseRepairReference(repair.with);
  if (!replacement) return refuse("invalid", "Name the new Reference as path#symbol, path#L10-20 or a file path.");
  if (own.evidence.some((anchor) => sameReference(anchor, replacement))) {
    return refuse("invalid", `"${feature.name}" already cites ${referenceUnitKey(replacement)}.`);
  }
  own.evidence[at] = replacement;
  return { ok: true, draft };
}

/**
 * What a repair would write, for the review: every check of the write runs,
 * and the new Reference is captured in memory only. Nothing is written.
 */
export async function previewStructuralRepair(
  input: RepairInput,
): Promise<StructuralRepairPreview | StructuralRepairRefusal> {
  const resolved = await resolve(input);
  if (!resolved.ok) return resolved;
  const planned = repairDraft(resolved.map, resolved.feature, resolved.evidence, input.repair);
  if (!planned.ok) return planned;
  const preview = await previewFeatureMapWrite({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    baseRevision: resolved.revision,
    draft: planned.draft,
    ...(input.git ? { git: input.git } : {}),
  });
  if (!preview.ok) return refuse(writeRefusalCode(preview.code), preview.message);
  const prior = resolved.feature.evidence;
  const capture = findFeature(preview.map, resolved.feature.featureId)?.evidence.find(
    entry => !prior.some(held => sameReference(held.reference, entry.reference)),
  )?.capture;
  return {
    ok: true,
    revision: resolved.revision,
    changes: diffFeatureMap(resolved.map, planned.draft).features,
    ...(capture?.state === "captured" ? { capture: capture.snapshot } : {}),
  };
}

/**
 * Write a repair the reader reviewed. It is built again from the map as it is
 * now, and written only when that map is still the revision the review was
 * shown, and, for a repair of a Broken Reference, the Feature's evidence
 * still reads Broken.
 */
export async function applyStructuralRepair(
  input: RepairInput & { seenRevision: string; now?: () => Date },
): Promise<StructuralRepairResult> {
  const resolved = await resolve(input);
  if (!resolved.ok) return resolved;
  if (resolved.revision !== input.seenRevision) {
    return refuse(
      "revision-conflict",
      "The Feature map changed after this repair was shown. Review the repair again against the map as it is now.",
    );
  }
  const planned = repairDraft(resolved.map, resolved.feature, resolved.evidence, input.repair);
  if (!planned.ok) return planned;
  const written = await integrateFeatureMap({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    baseRevision: resolved.revision,
    draft: planned.draft,
    ...(input.git ? { git: input.git } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (!written.ok) return refuse(writeRefusalCode(written.code), written.message);
  return { ok: true, revision: written.revision, captured: written.captured };
}

function writeRefusalCode(code: string): StructuralRepairRefusal["code"] {
  if (code === "forbidden" || code === "busy" || code === "revision-conflict") return code;
  // A new Reference that does not resolve, and anything else the integrator
  // refuses in the draft, is something this repair cannot take.
  return code === "evidence-refused" || code === "invalid" ? "invalid" : "conflict";
}
