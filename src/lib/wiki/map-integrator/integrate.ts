/**
 * The **Map integrator** (CONTEXT.md): the one write path of the Feature map.
 *
 * A flow of its own, beside Publication, whose closed intent set writes Pages
 * only. It shares Publication's primitives and none of its policy: the wiki
 * write lock, the caller's authority, the atomic replace and the Reference
 * reading that hashes a Page's evidence.
 *
 * A write is a whole {@link FeatureMapDraft} plus the revision of the map it
 * was built from. Under the lock the integrator reads the file, refuses a map
 * that moved or that it cannot read, resolves the draft against the map it
 * read, mints every new id, checks the links the write adds, captures the
 * evidence it must, and replaces the file in one rename. Nothing it decides
 * rests on a read taken before the lock.
 *
 * What it owns, and never takes from a caller or an Agent: the map id, every
 * Feature id and Feature domain id, and every hash, snapshot and capture time
 * of Map evidence.
 *
 * A **Hand-over** to another project's Feature is not this map's to hold
 * (COD-291): it is stored in the `workspace-map.json` of the **Workspace**
 * that holds both projects, which sits above this layer. The writer hands the
 * integrator a {@link CrossMemberHandOverStore} that knows that Workspace;
 * the integrator checks every such Hand-over the write adds before anything
 * is written, writes the map, and then has the store write them. One a map
 * written before that rule still holds is carried as it is, until a move
 * takes it out ({@link withdrawCrossProjectHandOvers}).
 *
 * It writes to the WikiTarget it is given. It never reads the registry, so a
 * write cannot land in the app's current project by default.
 */

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { systemGit, type GitPort } from "@/lib/git";
import { zodIssueLines } from "@/lib/outcome";
import {
  captureMapEvidence,
  readSourceSnapshot,
  type MapEvidenceRefusal,
  type SourceSnapshotReading,
} from "@/lib/drift/map-evidence";
import {
  newFeatureDomainId,
  newFeatureId,
  newFeatureMapId,
  type FeatureDomainId,
  type FeatureId,
} from "@/lib/wiki/feature-map/id";
import { featureMapRevision, readFeatureMap, type FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP, type FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import {
  FEATURE_MAP_SCHEMA_VERSION,
  FeatureMapSchema,
  type Feature,
  type FeatureMap,
  type FeaturePageLink,
  type HandOver,
  type MapEvidence,
  type RetiredFeature,
  type StateChartLink,
} from "@/lib/wiki/feature-map/schema";
import { reviewUnknowns, type UnknownReview } from "@/lib/wiki/feature-map/unknowns";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { pageIdKey } from "@/lib/wiki/page/page-url";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { referenceUnitKey, sameReference, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { ensureWikiDirHygieneBestEffort } from "@/lib/wiki/store/wiki-dir-hygiene";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { withWikiWriteOrBusy } from "@/lib/wiki/store/write-lock";
import {
  FeatureMapDraftSchema,
  type DraftDomainRef,
  type DraftFeature,
  type FeatureMapDraft,
} from "./draft";

/** Why the file on disk cannot be the base of a write. */
type UnavailableState = Exclude<FeatureMapLoad["status"], "ok" | "missing">;

/**
 * Why a write was refused. Nothing was written in any of these cases.
 *
 * - `forbidden`: the caller's authority may not write the map;
 * - `busy`: another writer held the wiki lock past the wait;
 * - `map-unavailable`: the file is corrupt, of a version this build cannot
 *   read, or unreadable. It is never replaced, since what it holds is unknown;
 * - `revision-conflict`: the file is not the one the draft was built from;
 * - `invalid`: the draft is not a map: its shape, an id it may not carry, an
 *   entry left out without being removed, a link to a target that is not
 *   there, or a rule of the map itself;
 * - `evidence-refused`: a Reference the write must capture does not resolve;
 * - `source-unavailable`: there is no commit to capture against, or HEAD
 *   moved while the evidence was read.
 */
export type MapWriteRefusal = { ok: false; message: string } & (
  | { code: "forbidden" | "busy" | "source-unavailable" }
  | { code: "map-unavailable"; state: UnavailableState }
  | { code: "revision-conflict"; expected: FeatureMapRevision; found: FeatureMapRevision }
  | { code: "invalid"; problems: string[] }
  | { code: "evidence-refused"; refusals: MapEvidenceRefusal[] }
);

/** A Reference a verified Feature already held and that could not be captured again. */
export type UnverifiedEvidence = { featureId: FeatureId; reference: ReferenceAnchor; reason: string };

export type MapWritePlan = {
  /** The map as the write leaves it. */
  map: FeatureMap;
  /** The id minted for each new entry of the draft, by its draft key. */
  minted: { features: Record<string, FeatureId>; featureDomains: Record<string, FeatureDomainId> };
  /** Evidence the write could not capture again and stores as not captured, with why. */
  unverified: UnverifiedEvidence[];
  /** How many References the write captured. */
  captured: number;
  /** The Hand-overs to other projects' Features the write adds, stored in a Workspace rather than in `map`. */
  crossMember: CrossMemberHandOverWrite[];
};

export type MapWriteResult =
  | ({
      ok: true;
      /** The revision of the file as the write leaves it. */
      revision: FeatureMapRevision;
      /** False when the map already read as the draft says: the file was not touched. */
      changed: boolean;
      /**
       * Why the Workspace did not store `crossMember` after the map was
       * written; absent when it did, or when there were none. The map stays
       * written, and writing the same Hand-overs again stores them.
       */
      crossMemberProblem?: string;
    } & MapWritePlan)
  | MapWriteRefusal;

/**
 * What the app can say of a Feature in another project's map: `held` and
 * `retired` as that map says, `missing` when the map holds no Feature of that
 * id, `unchecked` when the project or its map cannot be read here.
 */
export type ForeignFeatureState = "held" | "retired" | "missing" | "unchecked";

/** Looks a Feature up in another registered project's map. Only the app has one. */
export type ForeignFeatureCheck = (projectId: ProjectId, featureId: FeatureId) => Promise<ForeignFeatureState>;

/**
 * A Hand-over the write adds from a Feature of this map (`from`, its id
 * minted by now for a new one) to another project's Feature, which a
 * Workspace stores. `at` is where the draft names it, for a refusal.
 */
export type CrossMemberHandOverWrite = {
  at: string;
  from: FeatureId;
  to: { projectId: ProjectId; featureId: FeatureId };
  /** Written by a writer that could not look the target up. */
  unverified: boolean;
};

/**
 * Where the Hand-overs a write adds to another project's Features are
 * stored: the Workspace that holds both projects, as the writer finds it
 * (the app through the registry, the Live endpoint and the CLI through
 * `CODEWIKI_WORKSPACE_DIR`).
 */
export type CrossMemberHandOverStore = {
  /** Why some of `entries` cannot be stored, one line each naming its `at`; empty when all can. Asked before anything is written. */
  check(entries: readonly CrossMemberHandOverWrite[]): Promise<string[]>;
  /** Store `entries`, after the map is written. A throw is reported with the result, never undone into the map. */
  write(entries: readonly CrossMemberHandOverWrite[]): Promise<void>;
};

export type MapWriteInput = {
  /** Source root: where Map evidence resolves and hashes. */
  cwd: string;
  /** Wiki dir: the map to write, and the Pages its links name. */
  wikiDir: string;
  /** Who the write acts for. Required: an omitted authority must not become a privileged one. */
  authority: CallerAuthority;
  /** The revision of the map the draft was built from; {@link NO_FEATURE_MAP} to create one. */
  baseRevision: FeatureMapRevision;
  /** A {@link FeatureMapDraft}. Unknown on purpose: the integrator validates it, whoever built it. */
  draft: unknown;
  /** A reviewer supplies these separately from the Agent-authored draft. */
  unknownReviews?: readonly UnknownReview[];
  /** Server-side check against the reviewed source, inside the lock and again before publication. */
  reviewConflict?: (planned?: FeatureMap) => Promise<string | null>;
  /**
   * Checks a hand-over the write adds to another project's Feature. Omitted
   * by a writer that cannot read other projects (the Live endpoint, the CLI),
   * which writes such a hand-over unchecked: the app reads it as unverified
   * until its target resolves.
   */
  foreignFeatures?: ForeignFeatureCheck;
  /**
   * Stores a Hand-over the write adds to another project's Feature. Without
   * one, a draft that adds such a Hand-over is refused: this map never holds
   * a new one.
   */
  crossMember?: CrossMemberHandOverStore;
  git?: GitPort;
  now?: () => Date;
  /** How long to wait for the wiki lock before answering `busy`. */
  waitMs?: number;
  /** Test seam for the final replace. */
  replace?: (path: string, contents: string) => Promise<void>;
};

const refuse = <R extends MapWriteRefusal>(refusal: R): R => refusal;

function invalid(problems: string[]): MapWriteRefusal {
  return refuse({
    ok: false,
    code: "invalid",
    problems,
    message: `The Feature map was not written: ${problems.join(" ")}`,
  });
}

function unavailable(load: Extract<FeatureMapLoad, { status: UnavailableState }>): MapWriteRefusal {
  const why =
    load.status === "corrupt"
      ? `it is corrupt (${load.problems.join("; ")})`
      : load.status === "unsupported-version"
        ? `it is of schema version ${load.found}, and this CodeWiki reads up to ${load.supported}`
        : `it could not be read (${load.reason})`;
  return refuse({
    ok: false,
    code: "map-unavailable",
    state: load.status,
    message:
      `${load.path} was not replaced: ${why}. CodeWiki never overwrites a Feature map it ` +
      `cannot read. Repair or remove the file, then write again.`,
  });
}

/* -------------------------------------------------------------------------- */
/* Identity                                                                    */
/* -------------------------------------------------------------------------- */

type Identity = {
  domainIdOf: (ref: DraftDomainRef) => FeatureDomainId;
  featureIds: FeatureId[];
  minted: MapWritePlan["minted"];
};

/**
 * Give every entry of the draft its id: the id the map already holds for an
 * existing entry, a freshly minted one for a new entry. Reports each way the
 * draft's identities do not fit the map it is built on.
 */
function resolveIdentity(
  draft: FeatureMapDraft,
  current: FeatureMap | null,
  now: number,
): { ok: true; identity: Identity } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const currentDomains = new Set<string>(current?.featureDomains.map((d) => d.domainId) ?? []);
  const currentFeatures = new Set<string>(current?.features.map((f) => f.featureId) ?? []);
  const retired = new Set<string>(current?.retiredFeatures.map((r) => r.featureId) ?? []);

  const minted: MapWritePlan["minted"] = { features: {}, featureDomains: {} };
  const keptDomains = new Set<string>();
  draft.featureDomains.forEach(({ ref, name }, i) => {
    const at = `featureDomains[${i}]`;
    if (ref.kind === "new") {
      if (minted.featureDomains[ref.key]) problems.push(`${at}: the draft key "${ref.key}" names two new Feature domains.`);
      else minted.featureDomains[ref.key] = newFeatureDomainId(now);
    } else if (!currentDomains.has(ref.domainId)) {
      problems.push(
        `${at}: ${ref.domainId} is not a Feature domain of this map. A new Feature domain ` +
          `(${JSON.stringify(name)}) takes no id: CodeWiki mints it.`,
      );
    } else if (keptDomains.has(ref.domainId)) {
      problems.push(`${at}: Feature domain ${ref.domainId} appears twice in the draft.`);
    } else {
      keptDomains.add(ref.domainId);
    }
  });

  const keptFeatures = new Set<string>();
  const featureIds = draft.features.map(({ ref, name }, i) => {
    const at = `features[${i}]`;
    if (ref.kind === "new") {
      if (minted.features[ref.key]) problems.push(`${at}: the draft key "${ref.key}" names two new Features.`);
      return (minted.features[ref.key] ??= newFeatureId(now));
    }
    if (!currentFeatures.has(ref.featureId)) {
      problems.push(
        retired.has(ref.featureId)
          ? `${at}: ${ref.featureId} is a Feature this map retired. An id is never reused: ` +
              `write ${JSON.stringify(name)} as a new Feature.`
          : `${at}: ${ref.featureId} is not a Feature of this map. A new Feature ` +
              `(${JSON.stringify(name)}) takes no id: CodeWiki mints it.`,
      );
    } else if (keptFeatures.has(ref.featureId)) {
      problems.push(`${at}: Feature ${ref.featureId} appears twice in the draft.`);
    }
    keptFeatures.add(ref.featureId);
    return ref.featureId;
  });

  // An entry the draft leaves out is a removal, and a removal is said.
  const removedFeatures = new Set<string>(draft.removedFeatures);
  const removedDomains = new Set<string>(draft.removedFeatureDomains);
  for (const feature of current?.features ?? []) {
    const kept = keptFeatures.has(feature.featureId);
    const removed = removedFeatures.has(feature.featureId);
    if (!kept && !removed) {
      problems.push(
        `Feature ${feature.featureId} (${JSON.stringify(feature.name)}) is in the map and not in the draft. ` +
          `Keep it, or list it in removedFeatures.`,
      );
    }
    if (kept && removed) {
      problems.push(`Feature ${feature.featureId} is both kept and listed in removedFeatures.`);
    }
  }
  for (const id of removedFeatures) {
    if (!currentFeatures.has(id)) problems.push(`removedFeatures: ${id} is not a Feature of this map.`);
  }
  for (const domain of current?.featureDomains ?? []) {
    const kept = keptDomains.has(domain.domainId);
    const removed = removedDomains.has(domain.domainId);
    if (!kept && !removed) {
      problems.push(
        `Feature domain ${domain.domainId} (${JSON.stringify(domain.name)}) is in the map and not in the draft. ` +
          `Keep it, or list it in removedFeatureDomains.`,
      );
    }
    if (kept && removed) {
      problems.push(`Feature domain ${domain.domainId} is both kept and listed in removedFeatureDomains.`);
    }
  }
  for (const id of removedDomains) {
    if (!currentDomains.has(id)) problems.push(`removedFeatureDomains: ${id} is not a Feature domain of this map.`);
  }
  draft.features.forEach(({ replaces }, i) => {
    for (const id of replaces) {
      if (!removedFeatures.has(id)) {
        problems.push(`features[${i}].replaces: ${id} is not a Feature this draft removes.`);
      }
    }
  });

  const unknownKeys: string[] = [];
  const domainIdOf = (ref: DraftDomainRef): FeatureDomainId => {
    if (ref.kind === "existing") return ref.domainId;
    const id = minted.featureDomains[ref.key];
    if (!id) unknownKeys.push(ref.key);
    // The schema reports a dangling id; a dangling key is reported below.
    return id ?? newFeatureDomainId(now);
  };
  for (const ref of [
    ...draft.featureDomains.flatMap((d) => (d.parent ? [d.parent] : [])),
    ...draft.features.flatMap((f) => (f.domain ? [f.domain] : [])),
  ]) {
    domainIdOf(ref);
  }
  for (const missing of new Set(unknownKeys)) {
    problems.push(`The draft key "${missing}" names no new Feature domain of this draft.`);
  }

  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, identity: { domainIdOf, featureIds, minted } };
}

/* -------------------------------------------------------------------------- */
/* Links                                                                       */
/* -------------------------------------------------------------------------- */

type LinkedPage = Extract<FeaturePageLink, { state: "linked" }>;
type LinkedChart = Extract<StateChartLink, { state: "linked" }>;

function chartLinks(feature: Pick<Feature, "stateCharts">): StateChartLink[] {
  return feature.stateCharts.applicability === "applicable" ? feature.stateCharts.links : [];
}

/**
 * Check every link the write adds against the Pages on disk. A link the map
 * already held on the same Feature is carried, not judged again: the reader
 * resolves every target on every read, so a target that was deleted since
 * shows as missing there, and one dead link does not block every later write.
 */
async function linkProblems(
  draft: FeatureMapDraft,
  featureIds: readonly FeatureId[],
  current: FeatureMap | null,
  wikiDir: string,
): Promise<string[]> {
  const before = new Map(current?.features.map((feature) => [feature.featureId as string, feature]) ?? []);
  const added: { at: string; page?: LinkedPage; chart?: LinkedChart }[] = [];
  draft.features.forEach((feature, i) => {
    const prior = before.get(featureIds[i]);
    const heldPages = new Set(
      prior?.pages.flatMap((link) => (link.state === "linked" ? [pageIdKey(link.pageId)] : [])) ?? [],
    );
    const heldCharts = new Set(
      (prior ? chartLinks(prior) : []).flatMap((link) =>
        link.state === "linked" ? [`${pageIdKey(link.ownerPageId)} ${link.chartId}`] : [],
      ),
    );
    feature.pages.forEach((link, j) => {
      if (link.state === "linked" && !heldPages.has(pageIdKey(link.pageId))) {
        added.push({ at: `features[${i}].pages[${j}]`, page: link });
      }
    });
    chartLinks(feature).forEach((link, j) => {
      if (link.state === "linked" && !heldCharts.has(`${pageIdKey(link.ownerPageId)} ${link.chartId}`)) {
        added.push({ at: `features[${i}].stateCharts.links[${j}]`, chart: link });
      }
    });
  });
  if (added.length === 0) return [];

  const pages = new Map<string, LoadedPage>();
  for (const page of await loadWikiPages(wikiDir)) {
    if (page.id && !pages.has(pageIdKey(page.id))) pages.set(pageIdKey(page.id), page);
  }
  // One compile per owner Page, however many charts of it the write links.
  const charts = new Map<string, Promise<{ ok: true; ids: string[] } | { ok: false; errors: string[] }>>();
  const chartsOf = (page: LoadedPage) => {
    let read = charts.get(page.slug);
    if (!read) {
      read = checkPageRenderability(page.source).then((result) =>
        result.ok
          ? { ok: true as const, ids: result.stateCharts.map((chart) => chart.id) }
          : { ok: false as const, errors: result.errors },
      );
      charts.set(page.slug, read);
    }
    return read;
  };

  const pending = "A link to a target that does not exist yet must be `pending`.";
  const problems: string[] = [];
  for (const { at, page, chart } of added) {
    if (page) {
      if (!pages.has(pageIdKey(page.pageId))) {
        problems.push(`${at}: no Page of this wiki has the id ${page.pageId}. ${pending}`);
      }
      continue;
    }
    if (!chart) continue;
    const owner = pages.get(pageIdKey(chart.ownerPageId));
    if (!owner) {
      problems.push(`${at}: no Page of this wiki has the id ${chart.ownerPageId}. ${pending}`);
      continue;
    }
    const held = await chartsOf(owner);
    if (!held.ok) {
      problems.push(
        `${at}: the owner Page ${chart.ownerPageId} does not render, so it holds no State chart ` +
          `(${held.errors.join("; ")}). ${pending}`,
      );
    } else if (!held.ids.includes(chart.chartId)) {
      const has = held.ids.length > 0 ? `it holds ${held.ids.map((id) => `"${id}"`).join(", ")}` : "it holds none";
      problems.push(
        `${at}: Page ${chart.ownerPageId} holds no State chart "${chart.chartId}" (${has}). ${pending}`,
      );
    }
  }
  return problems;
}

/* -------------------------------------------------------------------------- */
/* Evidence                                                                    */
/* -------------------------------------------------------------------------- */

type EvidencePlan =
  | { ok: true; evidence: MapEvidence[][]; unverified: UnverifiedEvidence[]; captured: number; head: string | null }
  | MapWriteRefusal;

/**
 * Decide the evidence of every Feature of the draft.
 *
 * A Reference the Feature already holds keeps the capture it has, byte for
 * byte, unless the draft verifies the Feature: verifying one Feature never
 * touches another's baseline. A Reference the Feature gains, and every
 * Reference of a verified Feature, is captured now.
 *
 * A Reference that cannot be captured refuses the write when it is new,
 * since a Feature is asserted only on evidence. When a verified Feature
 * already held it, the entry stays and says it is not captured and why: the
 * map then claims nothing about that code, which is true, and the write
 * reports it.
 */
async function planEvidence(
  draft: FeatureMapDraft,
  featureIds: readonly FeatureId[],
  current: FeatureMap | null,
  input: Pick<MapWriteInput, "cwd" | "git"> & { now: Date },
): Promise<EvidencePlan> {
  const before = new Map(current?.features.map((feature) => [feature.featureId as string, feature]) ?? []);
  let reading: SourceSnapshotReading | null = null;
  const evidence: MapEvidence[][] = [];
  const unverified: UnverifiedEvidence[] = [];
  const refusals: MapEvidenceRefusal[] = [];
  let captured = 0;

  for (const [i, feature] of draft.features.entries()) {
    const held = before.get(featureIds[i])?.evidence ?? [];
    const entries: MapEvidence[] = [];
    for (const reference of feature.evidence) {
      const prior = held.find((entry) => sameReference(entry.reference, reference));
      if (prior && !feature.verify) {
        entries.push(prior);
        continue;
      }
      if (!reading) {
        const snapshot = await readSourceSnapshot(input.cwd, input.git ?? systemGit);
        if (!snapshot.ok) {
          return refuse({ ok: false, code: "source-unavailable", message: snapshot.message });
        }
        reading = snapshot.reading;
      }
      const result = await captureMapEvidence(input.cwd, reference, reading, input.now);
      if (result.ok) {
        entries.push({ reference, capture: result.capture });
        captured += 1;
      } else if (prior) {
        const reason = `${result.refusal.message} Not captured at ${reading.commit}.`;
        entries.push({ reference: prior.reference, capture: { state: "uncaptured", reason } });
        unverified.push({ featureId: featureIds[i], reference: result.refusal.reference, reason });
      } else {
        refusals.push(result.refusal);
      }
    }
    evidence.push(entries);
  }

  if (refusals.length > 0) {
    return refuse({
      ok: false,
      code: "evidence-refused",
      refusals,
      message:
        `The Feature map was not written: ${refusals.length === 1 ? "a Reference does" : "References do"} ` +
        `not resolve (${refusals.map((refusal) => referenceUnitKey(refusal.reference)).join(", ")}). ` +
        `A Feature is asserted only on evidence CodeWiki can capture.`,
    });
  }
  return { ok: true, evidence, unverified, captured, head: reading?.head ?? null };
}

/* -------------------------------------------------------------------------- */
/* The plan                                                                    */
/* -------------------------------------------------------------------------- */

function retiredEntries(
  draft: FeatureMapDraft,
  featureIds: readonly FeatureId[],
  current: FeatureMap | null,
): RetiredFeature[] {
  const names = new Map(current?.features.map((feature) => [feature.featureId as string, feature.name]) ?? []);
  const newlyRetired = draft.removedFeatures.map((featureId) => ({
    featureId,
    name: names.get(featureId) ?? featureId,
    successors: draft.features.flatMap((feature, i) =>
      feature.replaces.includes(featureId) ? [featureIds[i]] : [],
    ),
  }));
  return [...(current?.retiredFeatures ?? []), ...newlyRetired];
}

/* -------------------------------------------------------------------------- */
/* Hand-overs                                                                  */
/* -------------------------------------------------------------------------- */

const handOverKey = (entry: HandOver | { projectId: ProjectId; featureId: FeatureId }): string =>
  "projectId" in entry ? `${entry.projectId} ${entry.featureId}` : entry.featureId;

/**
 * Each draft Feature's hand-overs as the map stores them. A Feature of this
 * draft is named by its id once minted; one the draft removes takes the
 * hand-overs to it along (the review diff shows each); any other name the
 * draft does not hold is refused. A hand-over the write adds to another
 * project's Feature is checked when the writer can read that project, and
 * refused when that map holds no such Feature, or retired it; one the writer
 * cannot check is marked `unverified`. Such a hand-over goes to
 * `crossMember`, for a Workspace to store, and never into the map; one the
 * map already holds on that Feature, from before that rule, stays there.
 */
async function resolveHandOvers(
  draft: FeatureMapDraft,
  featureIds: readonly FeatureId[],
  minted: MapWritePlan["minted"],
  current: FeatureMap | null,
  check: ForeignFeatureCheck | undefined,
): Promise<
  { ok: true; handsOverTo: HandOver[][]; crossMember: CrossMemberHandOverWrite[] } | { ok: false; problems: string[] }
> {
  const problems: string[] = [];
  const crossMember: CrossMemberHandOverWrite[] = [];
  const held = new Set<string>(featureIds);
  const removed = new Set<string>(draft.removedFeatures);
  const before = new Map(
    current?.features.map((feature) => [
      feature.featureId as string,
      new Map(feature.handsOverTo.map((entry) => [handOverKey(entry), entry])),
    ]) ?? [],
  );
  const handsOverTo: HandOver[][] = [];
  for (const [i, feature] of draft.features.entries()) {
    const out: HandOver[] = [];
    for (const [j, entry] of feature.handsOverTo.entries()) {
      const at = `features[${i}].handsOverTo[${j}]`;
      if ("feature" in entry) {
        const { feature: ref } = entry;
        if (ref.kind === "existing" && removed.has(ref.featureId)) continue;
        const featureId = ref.kind === "existing" ? ref.featureId : minted.features[ref.key];
        if (featureId === undefined) {
          problems.push(`${at}: the draft key "${ref.kind === "new" ? ref.key : ""}" names no new Feature of this draft.`);
        } else if (!held.has(featureId)) {
          problems.push(`${at}: ${featureId} is not a Feature this draft holds.`);
        } else {
          out.push({ featureId });
        }
        continue;
      }
      const stored: HandOver = { projectId: entry.projectId, featureId: entry.featureId };
      const known = before.get(featureIds[i]!)?.get(handOverKey(stored));
      const unverified: HandOver = { ...stored, unverified: true };
      if (known) {
        // Held already: a target that went missing since is the reader's to
        // show, never a reason to refuse an unrelated write. An unverified
        // one is cleared once a writer that can look finds its target.
        const wasUnverified = "unverified" in known && known.unverified === true;
        const found = wasUnverified && check !== undefined && (await check(entry.projectId, entry.featureId)) === "held";
        out.push(wasUnverified && !found ? unverified : stored);
        continue;
      }
      const state = check ? await check(entry.projectId, entry.featureId) : "unchecked";
      if (state === "missing") {
        problems.push(`${at}: project ${entry.projectId} holds no Feature ${entry.featureId}.`);
      } else if (state === "retired") {
        problems.push(
          `${at}: project ${entry.projectId} retired Feature ${entry.featureId}. Name the Feature that took its place.`,
        );
      } else if (!crossMember.some((other) => other.from === featureIds[i] && handOverKey(other.to) === handOverKey(stored))) {
        crossMember.push({
          at,
          from: featureIds[i]!,
          to: { projectId: entry.projectId, featureId: entry.featureId },
          unverified: state !== "held",
        });
      }
    }
    handsOverTo.push(out);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, handsOverTo, crossMember };
}

function featureOf(
  draft: DraftFeature,
  featureId: FeatureId,
  domainId: FeatureDomainId | null,
  evidence: MapEvidence[],
  handsOverTo: HandOver[],
): Feature {
  return {
    featureId,
    name: draft.name,
    userGoal: draft.userGoal,
    actor: draft.actor,
    expectedOutcome: draft.expectedOutcome,
    boundary: draft.boundary,
    nonGoals: draft.nonGoals,
    domainId,
    evidence,
    pages: draft.pages,
    stateCharts: draft.stateCharts,
    handsOverTo,
  };
}

type Planned = { ok: true; plan: MapWritePlan; head: string | null } | MapWriteRefusal;

/**
 * Everything a write decides, without writing: the map it would leave, from
 * the draft and the map just read. The commit and the preview share it, so
 * what a reviewer is shown is what an approval writes, new ids and capture
 * times apart.
 */
async function planWrite(input: MapWriteInput, current: FeatureMap | null): Promise<Planned> {
  const parsed = FeatureMapDraftSchema.safeParse(input.draft);
  if (!parsed.success) {
    // A caller-supplied id, hash or snapshot fails here: the draft has no key for one.
    return invalid(zodIssueLines(parsed.error).map((line) => `draft ${line}.`));
  }
  const draft = parsed.data;
  if (input.unknownReviews?.length && input.authority !== "human") return invalid(["Only a reviewer may close an Unknown."]);
  const questions = reviewUnknowns(draft.unknowns, current?.unknownReviews ?? [], input.unknownReviews ?? []);
  if (!questions.ok) return invalid([questions.problem]);
  const now = input.now?.() ?? new Date();

  const resolved = resolveIdentity(draft, current, now.getTime());
  if (!resolved.ok) return invalid(resolved.problems);
  const { domainIdOf, featureIds, minted } = resolved.identity;

  const links = await linkProblems(draft, featureIds, current, input.wikiDir);
  if (links.length > 0) return invalid(links);

  const handOvers = await resolveHandOvers(draft, featureIds, minted, current, input.foreignFeatures);
  if (!handOvers.ok) return invalid(handOvers.problems);
  if (handOvers.crossMember.length > 0) {
    const stores = input.crossMember
      ? await input.crossMember.check(handOvers.crossMember)
      : handOvers.crossMember.map(
          ({ at }) =>
            `${at}: a Hand-over to another project's Feature is stored in the workspace-map.json of the Workspace ` +
            "that holds both projects, and this write has no Workspace to store it in.",
        );
    if (stores.length > 0) return invalid(stores);
  }

  const evidence = await planEvidence(draft, featureIds, current, { cwd: input.cwd, git: input.git, now });
  if (!evidence.ok) return evidence;

  const candidate = {
    schemaVersion: FEATURE_MAP_SCHEMA_VERSION,
    mapId: current?.mapId ?? newFeatureMapId(now.getTime()),
    appScope: draft.appScope,
    checkedScope: draft.checkedScope,
    unknowns: questions.unknowns,
    ...(questions.unknownReviews && { unknownReviews: questions.unknownReviews }),
    featureDomains: draft.featureDomains.map((domain) => ({
      domainId: domainIdOf(domain.ref),
      name: domain.name,
      parentDomainId: domain.parent ? domainIdOf(domain.parent) : null,
    })),
    features: draft.features.map((feature, i) =>
      featureOf(
        feature,
        featureIds[i],
        feature.domain ? domainIdOf(feature.domain) : null,
        evidence.evidence[i],
        handOvers.handsOverTo[i]!,
      ),
    ),
    retiredFeatures: retiredEntries(draft, featureIds, current),
  };
  // The map's own rules, by the one definition of a valid map: a containment
  // cycle, a Reference cited twice, an id that names two things.
  const map = FeatureMapSchema.safeParse(candidate);
  if (!map.success) return invalid(zodIssueLines(map.error).map((line) => `${line}.`));

  return {
    ok: true,
    plan: {
      map: map.data,
      minted,
      unverified: evidence.unverified,
      captured: evidence.captured,
      crossMember: handOvers.crossMember,
    },
    head: evidence.head,
  };
}

function baseOf(
  read: Awaited<ReturnType<typeof readFeatureMap>>,
  baseRevision: FeatureMapRevision,
): { ok: true; current: FeatureMap | null; revision: FeatureMapRevision } | MapWriteRefusal {
  const { load, revision } = read;
  if (load.status === "corrupt" || load.status === "unsupported-version" || load.status === "unreadable") {
    return unavailable(load);
  }
  const found = revision ?? NO_FEATURE_MAP;
  if (found !== baseRevision) {
    return refuse({
      ok: false,
      code: "revision-conflict",
      expected: baseRevision,
      found,
      message:
        found === NO_FEATURE_MAP
          ? `The Feature map this change was built from is gone from ${load.path}. Nothing was written.`
          : baseRevision === NO_FEATURE_MAP
            ? `${load.path} now holds a Feature map, and this write would have created one. ` +
              `Nothing was written, and nothing was merged: review the change against the map that is there.`
            : `${load.path} changed since this change was built (expected ${baseRevision}, found ${found}). ` +
              `Nothing was written, and nothing was merged: review the change against the current map.`,
    });
  }
  return { ok: true, current: load.status === "ok" ? load.map : null, revision: found };
}

/**
 * What a write of `draft` would leave, without writing or locking. For a
 * review: it runs every check of the write, and captures in memory only.
 */
export async function previewFeatureMapWrite(
  input: Omit<MapWriteInput, "replace" | "waitMs">,
): Promise<({ ok: true } & MapWritePlan) | MapWriteRefusal> {
  if (!mayWriteFeatureMap(input.authority)) {
    return refuse({ ok: false, code: "forbidden", message: FEATURE_MAP_FORBIDDEN });
  }
  const base = baseOf(await readFeatureMap(input.wikiDir), input.baseRevision);
  if (!base.ok) return base;
  const planned = await planWrite(input, base.current);
  return planned.ok ? { ok: true, ...planned.plan } : planned;
}

/** Validate a draft against the map it was built from, and commit it. */
export async function integrateFeatureMap(input: MapWriteInput): Promise<MapWriteResult> {
  if (!mayWriteFeatureMap(input.authority)) {
    return refuse({ ok: false, code: "forbidden", message: FEATURE_MAP_FORBIDDEN });
  }
  const git = input.git ?? systemGit;

  const locked = await withWikiWriteOrBusy(input.wikiDir, async (): Promise<MapWriteResult> => {
    const read = await readFeatureMap(input.wikiDir);
    const base = baseOf(read, input.baseRevision);
    if (!base.ok) return base;
    const conflict = await input.reviewConflict?.();
    if (conflict) return refuse({ ok: false, code: "source-unavailable", message: conflict });

    const planned = await planWrite(input, base.current);
    if (!planned.ok) return planned;
    const { plan } = planned;

    // A capture names the commit read before the hashes were taken. Had HEAD
    // moved while they were, some would be the content of another commit.
    if (planned.head !== null) {
      const head = await git.headFullSha(input.cwd);
      if (!head.ok || head.value !== planned.head) {
        return refuse({
          ok: false,
          code: "source-unavailable",
          message:
            "HEAD moved while Map evidence was being captured, so the captures would name a commit " +
            "they were not all read at. Nothing was written. Write again.",
        });
      }
    }

    const source = serializeFeatureMap(plan.map);
    const path = read.load.path;
    const revision = featureMapRevision(source);
    if (revision === base.revision) return { ok: true, revision, changed: false, ...plan };

    await mkdir(dirname(path), { recursive: true });
    if (input.reviewConflict) {
      const check = input.reviewConflict;
      let refusal: MapWriteRefusal | undefined;
      const beforeRename = async () => {
        const current = baseOf(await readFeatureMap(input.wikiDir), input.baseRevision);
        if (!current.ok) refusal = current;
        else {
          const reason = await check(plan.map);
          if (reason) refusal = { ok: false, code: "source-unavailable", message: reason };
        }
        if (refusal) throw new Error(refusal.message);
      };
      try {
        if (input.replace) {
          await beforeRename();
          await input.replace(path, source);
        } else await atomicReplace(path, source, { beforeRename });
      } catch (error) {
        if (refusal) return refusal;
        throw error;
      }
    } else await (input.replace ?? atomicReplace)(path, source);
    await ensureWikiDirHygieneBestEffort(input.wikiDir, "a Feature map write");
    return { ok: true, revision, changed: true, ...plan };
  }, input.waitMs === undefined ? {} : { waitMs: input.waitMs });

  if (!locked.ok) {
    return refuse({
      ok: false,
      code: "busy",
      message: "The wiki is busy with another write. The Feature map was not written. Try again.",
    });
  }
  const result = locked.value;
  // After the map and outside its lock: the Workspace's file has a lock of its
  // own, and a Feature the map has just minted is one the Hand-over can name.
  if (!result.ok || result.crossMember.length === 0 || !input.crossMember) return result;
  try {
    await input.crossMember.write(result.crossMember);
    return result;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    const count = result.crossMember.length;
    return {
      ...result,
      crossMemberProblem:
        `The Feature map was written, and the Workspace did not store its ${count === 1 ? "Hand-over" : `${count} Hand-overs`} ` +
        `to another project's Feature: ${why} Write ${count === 1 ? "it" : "them"} again to store ${count === 1 ? "it" : "them"}.`,
    };
  }
}

/** A Hand-over a map written before COD-291 holds to another project's Feature, named by both ends. */
export type HeldCrossProjectHandOver = { from: FeatureId; to: { projectId: ProjectId; featureId: FeatureId } };

/**
 * Take the cross-project Hand-overs `entries` out of the map at
 * `baseRevision`: the second half of a move to a Workspace's
 * `workspace-map.json`, which has stored them already. Refused, with nothing
 * written, as any write is: the map moved since, cannot be read, or the wiki
 * is busy. An entry the map no longer holds is skipped, so a move that is run
 * again after a stop finishes what it began.
 */
export async function withdrawCrossProjectHandOvers(input: {
  wikiDir: string;
  authority: CallerAuthority;
  baseRevision: FeatureMapRevision;
  entries: readonly HeldCrossProjectHandOver[];
  waitMs?: number;
}): Promise<{ ok: true; revision: FeatureMapRevision; removed: number } | MapWriteRefusal> {
  if (!mayWriteFeatureMap(input.authority)) {
    return refuse({ ok: false, code: "forbidden", message: FEATURE_MAP_FORBIDDEN });
  }
  const going = new Set(input.entries.map((entry) => `${entry.from} ${handOverKey(entry.to)}`));
  const locked = await withWikiWriteOrBusy(
    input.wikiDir,
    async (): Promise<{ ok: true; revision: FeatureMapRevision; removed: number } | MapWriteRefusal> => {
      const read = await readFeatureMap(input.wikiDir);
      const base = baseOf(read, input.baseRevision);
      if (!base.ok) return base;
      if (!base.current) return { ok: true, revision: base.revision, removed: 0 };
      let removed = 0;
      const candidate = {
        ...base.current,
        features: base.current.features.map((feature) => {
          const handsOverTo = feature.handsOverTo.filter(
            (entry) => !("projectId" in entry && going.has(`${feature.featureId} ${handOverKey(entry)}`)),
          );
          removed += feature.handsOverTo.length - handsOverTo.length;
          return { ...feature, handsOverTo };
        }),
      };
      if (removed === 0) return { ok: true, revision: base.revision, removed };
      const map = FeatureMapSchema.safeParse(candidate);
      if (!map.success) return invalid(zodIssueLines(map.error).map((line) => `${line}.`));
      const source = serializeFeatureMap(map.data);
      await atomicReplace(read.load.path, source);
      return { ok: true, revision: featureMapRevision(source), removed };
    },
    input.waitMs === undefined ? {} : { waitMs: input.waitMs },
  );
  return locked.ok
    ? locked.value
    : refuse({
        ok: false,
        code: "busy",
        message: "The wiki is busy with another write. Its Feature map was not written. Try again.",
      });
}
