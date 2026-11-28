/**
 * The Feature map as an Agent reads and edits it, shared by the Live endpoint
 * and the CLI.
 *
 * A read shows the map at a glance (every Feature by id, name, domain and
 * goal) or one Feature in full, with its hand-overs and the Features of this
 * map that hand over to it. An edit names only what changes: Features whose
 * text, evidence or hand-overs change, Features to add by a key, and Features
 * to remove. CodeWiki turns it into a draft of the map at the revision the
 * edit names and writes that through the Map integrator, so an edit is
 * checked, captured and refused exactly as an approval in the app is. A dry
 * run stops before the write and returns the review diff.
 *
 * Neither surface reads the registry, so a hand-over to another project's
 * Feature is written unverified, and no read says where a Feature is reached
 * from in another project.
 */

import { z } from "zod";
import type { GitPort } from "@/lib/git";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { readFeatureMap, type FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import { domainPath } from "@/lib/wiki/feature-map/outline";
import { relatedFeatures, relateFeatures } from "@/lib/wiki/feature-map/relations";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import { diffFeatureMap, type MapDiff } from "@/lib/wiki/map-integrator/diff";
import { draftOfMap, type DraftFeature, type DraftHandOver, type FeatureMapDraft } from "@/lib/wiki/map-integrator/draft";
import {
  integrateFeatureMap,
  previewFeatureMapWrite,
  type MapWriteRefusal,
} from "@/lib/wiki/map-integrator/integrate";
import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import type { WikiTarget } from "@/lib/wiki/store/target";

/** Why there is no map to read, in one sentence; null when there is one. */
function unavailable(load: FeatureMapLoad): { status: Exclude<FeatureMapLoad["status"], "ok">; message: string } | null {
  switch (load.status) {
    case "ok":
      return null;
    case "missing":
      return { status: "missing", message: `There is no Feature map at ${load.path}. Generate one in the web app.` };
    case "corrupt":
      return { status: "corrupt", message: `${load.path} is not a valid Feature map: ${load.problems.join("; ")}` };
    case "unsupported-version":
      return {
        status: "unsupported-version",
        message: `${load.path} is schema version ${load.found}; this CodeWiki reads up to ${load.supported}.`,
      };
    case "unreadable":
      return { status: "unreadable", message: `${load.path} cannot be read: ${load.reason}` };
  }
}

/** One Feature as the map at a glance lists it. */
export type FeatureMapEntry = {
  featureId: string;
  name: string;
  /** Its Feature domains, outermost first, joined with " › "; null for none. */
  domain: string | null;
  userGoal: string;
  /** How many Features it hands over to, in this project or another. */
  handsOver: number;
};

/** A hand-over as a reader is told it: a Feature of this map by name, another project's by its ids. */
export type HandOverView =
  | { featureId: string; name: string }
  | { projectId: string; featureId: string; unverified: boolean };

/** One Feature in full. */
export type FeatureDetail = {
  featureId: string;
  name: string;
  domain: string | null;
  userGoal: string;
  actor: string;
  expectedOutcome: string;
  boundary: string;
  nonGoals: string[];
  /** Each Reference with whether its capture is fresh as stored (`captured`) or not captured. */
  evidence: { reference: string; captured: boolean }[];
  /** Linked Page ids, and the Pages still to write. */
  pages: { linked: string[]; toWrite: string[] };
  stateChart: { applicability: string; reason: string; linked: string[]; toWrite: string[] };
  handsOverTo: HandOverView[];
  /** The Features of this map that hand over to it. Derived, stored nowhere. */
  reachedFrom: { featureId: string; name: string }[];
  /** The Features that share a State chart, a hand-over, a Page or a source file with it, strongest kind first. */
  related: { featureId: string; name: string; kinds: string[] }[];
};

export type FeatureMapReadResult =
  | {
      status: "ok";
      revision: string;
      appScope: string;
      domains: { domainId: string; name: string; parentDomainId: string | null }[];
      features: FeatureMapEntry[];
      unknowns: string[];
    }
  | { status: "ok"; revision: string; feature: FeatureDetail }
  | { status: "no-such-feature"; message: string }
  | { status: Exclude<FeatureMapLoad["status"], "ok">; message: string };

const domainLabel = (map: FeatureMap, feature: Feature) => {
  const path = domainPath(map, feature);
  return path.length > 0 ? path.map((domain) => domain.name).join(" › ") : null;
};

/** A Feature by its id, or by its name as written, case aside. */
function lookUp(map: FeatureMap, ref: string): Feature | null {
  const name = ref.trim().toLowerCase();
  return map.features.find((feature) => feature.featureId === ref || feature.name.toLowerCase() === name) ?? null;
}

function detailOf(map: FeatureMap, feature: Feature): FeatureDetail {
  const byId = new Map(map.features.map((entry) => [entry.featureId as string, entry]));
  const charts = feature.stateCharts;
  const chartLinks = charts.applicability === "applicable" ? charts.links : [];
  return {
    featureId: feature.featureId,
    name: feature.name,
    domain: domainLabel(map, feature),
    userGoal: feature.userGoal,
    actor: feature.actor,
    expectedOutcome: feature.expectedOutcome,
    boundary: feature.boundary,
    nonGoals: feature.nonGoals,
    evidence: feature.evidence.map((entry) => ({
      reference: referenceUnitKey(entry.reference as ReferenceAnchor),
      captured: entry.capture.state !== "uncaptured",
    })),
    pages: {
      linked: feature.pages.flatMap((link) => (link.state === "linked" ? [link.pageId] : [])),
      toWrite: feature.pages.flatMap((link) => (link.state === "pending" ? [link.description] : [])),
    },
    stateChart: {
      applicability: charts.applicability,
      reason: charts.reason,
      linked: chartLinks.flatMap((link) => (link.state === "linked" ? [`${link.ownerPageId}#${link.chartId}`] : [])),
      toWrite: chartLinks.flatMap((link) => (link.state === "pending" ? [link.description] : [])),
    },
    handsOverTo: feature.handsOverTo.map((entry): HandOverView =>
      "projectId" in entry
        ? { projectId: entry.projectId, featureId: entry.featureId, unverified: entry.unverified === true }
        : { featureId: entry.featureId, name: byId.get(entry.featureId)?.name ?? entry.featureId },
    ),
    reachedFrom: map.features
      .filter((other) =>
        other.handsOverTo.some((entry) => !("projectId" in entry) && entry.featureId === feature.featureId),
      )
      .map((other) => ({ featureId: other.featureId, name: other.name })),
    related: relatedFeatures(relateFeatures(map), feature).map(({ feature: other, reasons }) => ({
      featureId: other.featureId,
      name: other.name,
      kinds: [...new Set(reasons.map((reason) => reason.kind))],
    })),
  };
}

/** The map at a glance, or the one Feature `feature` names by id or name. */
export async function featureMapOp(target: WikiTarget, opts: { feature?: string } = {}): Promise<FeatureMapReadResult> {
  const read = await readFeatureMap(target.wikiDir);
  const gap = unavailable(read.load);
  if (gap || read.load.status !== "ok") return gap!;
  const { map } = read.load;
  const revision = read.revision!;
  if (opts.feature !== undefined) {
    const feature = lookUp(map, opts.feature);
    if (!feature) {
      return {
        status: "no-such-feature",
        message: `The Feature map holds no Feature with the id or name "${opts.feature}". Read the map without a Feature to list them.`,
      };
    }
    return { status: "ok", revision, feature: detailOf(map, feature) };
  }
  return {
    status: "ok",
    revision,
    appScope: map.appScope,
    domains: map.featureDomains.map((domain) => ({
      domainId: domain.domainId,
      name: domain.name,
      parentDomainId: domain.parentDomainId,
    })),
    features: map.features.map((feature) => ({
      featureId: feature.featureId,
      name: feature.name,
      domain: domainLabel(map, feature),
      userGoal: feature.userGoal,
      handsOver: feature.handsOverTo.length,
    })),
    unknowns: map.unknowns,
  };
}

const text = z.string().trim().min(1);

/** A Reference as an edit names it: a file, a symbol in it, or a line range of it. */
const ReferenceEditSchema = z.strictObject({
  path: text,
  symbol: text.optional(),
  lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
});

/**
 * A Feature the user goes on with: `feature` is a Feature id of this map or
 * the key of a Feature this edit adds; with `project`, it is the Feature id
 * of that project's map, and `project` is its Project id.
 */
const HandOverEditSchema = z.strictObject({ feature: text, project: text.optional() });

const FieldsShape = {
  userGoal: text,
  actor: text,
  expectedOutcome: text,
  boundary: text,
  nonGoals: z.array(text),
  /** A Feature domain id of the map, or null for none. */
  domain: text.nullable(),
  evidence: z.array(ReferenceEditSchema).min(1),
  handsOverTo: z.array(HandOverEditSchema),
};

const StateChartEditSchema = z.strictObject({
  applicability: z.enum(["not-applicable", "undetermined"]),
  reason: text,
});

/** What an edit changes. Every list may be left out. */
export const FeatureMapEditSchema = z.strictObject({
  /** The revision of the map the edit was built from, as a read returned it. */
  baseRevision: text,
  /** Features the map holds, with only the fields that change. A field given replaces the whole field. */
  change: z
    .array(z.strictObject({ featureId: text, name: text, ...FieldsShape }).partial().required({ featureId: true }))
    .default([]),
  /** New Features, named by a key that means something only inside this edit. */
  add: z
    .array(
      z.strictObject({
        key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "is not a key: lowercase words joined by hyphens"),
        name: text,
        ...FieldsShape,
        nonGoals: FieldsShape.nonGoals.default([]),
        domain: FieldsShape.domain.default(null),
        handsOverTo: FieldsShape.handsOverTo.default([]),
        stateChart: StateChartEditSchema.optional(),
      }),
    )
    .default([]),
  /** Ids of Features to remove. A hand-over to one of them goes with it. */
  remove: z.array(text).default([]),
});

export type FeatureMapEdit = z.input<typeof FeatureMapEditSchema>;

function anchorOf(reference: z.infer<typeof ReferenceEditSchema>): ReferenceAnchor | string {
  if (reference.symbol !== undefined && reference.lines !== undefined) {
    return `${reference.path}: a Reference names a symbol or a line range, never both.`;
  }
  if (reference.symbol !== undefined) return { kind: "symbol", path: reference.path, symbol: reference.symbol };
  if (reference.lines !== undefined) return { kind: "lines", path: reference.path, lines: reference.lines };
  return { kind: "file", path: reference.path };
}

/** The draft an edit makes of `map`, or the problems that keep it from being one. */
function draftOfEdit(
  map: FeatureMap,
  edit: z.infer<typeof FeatureMapEditSchema>,
): { ok: true; draft: FeatureMapDraft } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const draft = draftOfMap(map);
  const addedKeys = new Set(edit.add.map((entry) => entry.key));
  const handOvers = (entries: readonly z.infer<typeof HandOverEditSchema>[]): DraftHandOver[] =>
    entries.map((entry) =>
      entry.project !== undefined
        ? { projectId: entry.project as never, featureId: entry.feature as never }
        : addedKeys.has(entry.feature)
          ? { feature: { kind: "new", key: entry.feature } }
          : { feature: { kind: "existing", featureId: entry.feature as FeatureId } },
    );
  const evidence = (at: string, entries: readonly z.infer<typeof ReferenceEditSchema>[]): ReferenceAnchor[] =>
    entries.flatMap((entry) => {
      const anchor = anchorOf(entry);
      if (typeof anchor === "string") {
        problems.push(`${at}: ${anchor}`);
        return [];
      }
      return [anchor];
    });
  const domain = (value: string | null): DraftFeature["domain"] =>
    value === null ? null : { kind: "existing", domainId: value as never };

  const removed = new Set(edit.remove);
  for (const featureId of edit.remove) {
    if (!map.features.some((feature) => feature.featureId === featureId)) {
      problems.push(`remove: the map holds no Feature with the id ${featureId}.`);
    }
  }
  edit.change.forEach((change, i) => {
    const at = `change[${i}]`;
    const held = draft.features.find(
      (entry) => entry.ref.kind === "existing" && entry.ref.featureId === change.featureId,
    );
    if (!held) {
      problems.push(`${at}.featureId: the map holds no Feature with the id ${change.featureId}.`);
      return;
    }
    if (removed.has(change.featureId)) problems.push(`${at}: ${change.featureId} is also removed by this edit.`);
    if (change.name !== undefined) held.name = change.name;
    if (change.userGoal !== undefined) held.userGoal = change.userGoal;
    if (change.actor !== undefined) held.actor = change.actor;
    if (change.expectedOutcome !== undefined) held.expectedOutcome = change.expectedOutcome;
    if (change.boundary !== undefined) held.boundary = change.boundary;
    if (change.nonGoals !== undefined) held.nonGoals = change.nonGoals;
    if (change.domain !== undefined) held.domain = domain(change.domain);
    if (change.evidence !== undefined) held.evidence = evidence(`${at}.evidence`, change.evidence);
    if (change.handsOverTo !== undefined) held.handsOverTo = handOvers(change.handsOverTo);
    // The new text is the writer's claim about the source as it is now.
    held.verify = true;
  });
  draft.features = draft.features.filter(
    (entry) => !(entry.ref.kind === "existing" && removed.has(entry.ref.featureId)),
  );
  draft.removedFeatures = [...removed] as FeatureId[];

  edit.add.forEach((entry, i) => {
    const at = `add[${i}]`;
    draft.features.push({
      ref: { kind: "new", key: entry.key },
      name: entry.name,
      userGoal: entry.userGoal,
      actor: entry.actor,
      expectedOutcome: entry.expectedOutcome,
      boundary: entry.boundary,
      nonGoals: entry.nonGoals,
      domain: domain(entry.domain),
      evidence: evidence(`${at}.evidence`, entry.evidence),
      pages: [],
      stateCharts: entry.stateChart ?? { applicability: "undetermined", reason: "Not judged when the Feature was added." },
      handsOverTo: handOvers(entry.handsOverTo),
      verify: true,
      replaces: [],
    });
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, draft };
}

export type FeatureMapEditResult =
  | {
      status: "written";
      /** The revision of the file as the write leaves it. */
      revision: string;
      changed: boolean;
      /** The Feature id minted for each Feature the edit added, by its key. */
      minted: Record<string, string>;
      diff: MapDiff;
    }
  | { status: "preview"; revision: string; diff: MapDiff }
  | ({ status: "refused" } & Pick<MapWriteRefusal, "code" | "message"> & { problems?: string[] });

function refused(refusal: MapWriteRefusal): FeatureMapEditResult {
  return {
    status: "refused",
    code: refusal.code,
    message: refusal.message,
    ...(refusal.code === "invalid" ? { problems: refusal.problems } : {}),
    ...(refusal.code === "evidence-refused"
      ? { problems: refusal.refusals.map((entry) => JSON.stringify(entry)) }
      : {}),
  };
}

/**
 * Apply `edit` to the map at its base revision: written through the Map
 * integrator, or, with `dryRun`, checked the same way and only previewed.
 * No foreign Feature check is passed: a hand-over to another project is
 * written unverified, as the caller never reads the registry.
 */
export async function editFeatureMapOp(
  target: WikiTarget,
  input: unknown,
  opts: { authority: CallerAuthority; dryRun?: boolean; git?: GitPort },
): Promise<FeatureMapEditResult> {
  const parsed = FeatureMapEditSchema.safeParse(input);
  if (!parsed.success) {
    return {
      status: "refused",
      code: "invalid",
      message: "The edit is not well formed. Nothing was written.",
      problems: parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`),
    };
  }
  const edit = parsed.data;
  const read = await readFeatureMap(target.wikiDir);
  const gap = unavailable(read.load);
  if (gap || read.load.status !== "ok") return { status: "refused", code: "map-unavailable", message: gap!.message };
  const current = read.load.map;
  if (read.revision !== edit.baseRevision) {
    return {
      status: "refused",
      code: "revision-conflict",
      message:
        `The Feature map changed since revision ${edit.baseRevision} was read (it is ${read.revision} now). ` +
        "Nothing was written: read the map again and build the edit on it.",
    };
  }
  const built = draftOfEdit(current, edit);
  if (!built.ok) {
    return { status: "refused", code: "invalid", message: "The edit does not fit the map. Nothing was written.", problems: built.problems };
  }
  const write = {
    cwd: target.cwd,
    wikiDir: target.wikiDir,
    authority: opts.authority,
    baseRevision: edit.baseRevision,
    draft: built.draft,
    ...(opts.git ? { git: opts.git } : {}),
  };
  if (opts.dryRun) {
    const preview = await previewFeatureMapWrite(write);
    if (!preview.ok) return refused(preview);
    return { status: "preview", revision: edit.baseRevision, diff: diffFeatureMap(current, built.draft) };
  }
  const result = await integrateFeatureMap(write);
  if (!result.ok) return refused(result);
  return {
    status: "written",
    revision: result.revision,
    changed: result.changed,
    minted: result.minted.features,
    diff: diffFeatureMap(current, built.draft),
  };
}

/** The diff as lines a person or an Agent reads. */
export function diffLines(diff: MapDiff): string[] {
  const lines: string[] = [];
  for (const change of diff.features) {
    if (change.kind === "added") {
      lines.push(`+ ${change.name}`, ...change.links.map((link) => `    ${link}`));
    } else if (change.kind === "removed") {
      lines.push(`- ${change.name} (${change.how})`);
    } else {
      lines.push(`~ ${change.name}`);
      for (const field of change.fields) lines.push(`    ${field.field}: ${field.before} → ${field.after}`);
      for (const link of change.links.added) lines.push(`    + ${link}`);
      for (const link of change.links.removed) lines.push(`    - ${link}`);
      for (const entry of change.evidence.added) lines.push(`    + evidence ${entry}`);
      for (const entry of change.evidence.removed) lines.push(`    - evidence ${entry}`);
    }
  }
  return lines;
}
