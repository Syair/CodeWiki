/**
 * A Feature map proposal: what an Agent answers, and how CodeWiki turns it
 * into a draft the Map integrator can write.
 *
 * The Agent submits meaning and References. It names a new Feature or Feature
 * domain by a key that means something only inside its answer, and an entry
 * the map already holds, or a Page, by the id the prompt showed it. The answer
 * has no field for a map id, a Feature id, a hash, a snapshot or a capture
 * time, and a field the schema does not know is refused: CodeWiki mints the
 * ids and takes the captures, in the integrator.
 *
 * A proposal adds to the map. It adds Features and Feature domains, and it
 * judges whether a State chart suits a Feature that is still `undetermined`.
 * It may also correct what a Feature the map holds says of itself, where the
 * source shows that text to be wrong: the Feature keeps its id, its name, its
 * place and its links. It does not rename, split, merge or remove a Feature
 * the map holds: those are explicit structural changes, with their own review.
 *
 * A Feature may hand over to another: one of this proposal's, one the map
 * holds, or, in a Workspace run, one of another member's that the brief
 * listed. A hand-over to another project is named by that project's Project
 * id and Feature id; one to anything the brief did not list is refused.
 *
 * Free of Node imports, so the review screen reads the same types.
 */

import { z } from "zod";
import { hasStateChartIdFormat } from "@/lib/wiki/page/id-format";
import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import { activeUnknowns } from "@/lib/wiki/feature-map/unknowns";
import { normalizedTitle } from "@/lib/wiki/search/title-match";
import type { SimilarFeature } from "./review-choices";
import { addedItem, diffFeatureMap, type MapDiff } from "@/lib/wiki/map-integrator/diff";
import {
  draftOfMap,
  emptyDraft,
  type DraftDomainRef,
  type DraftFeature,
  type DraftHandOver,
  type FeatureMapDraft,
} from "@/lib/wiki/map-integrator/draft";

/**
 * How many State charts one run may propose to have written. A budget on the
 * run's cost, and no claim about the Features it leaves unjudged: each of
 * those stays `undetermined`, and says that the budget is why.
 */
export const STATE_CHART_BUDGET = 3;

/** The reason a Feature carries when the budget, not a judgment, left it without a chart. */
export const BUDGET_REASON =
  `Not judged in this run. A run proposes at most ${STATE_CHART_BUDGET} State charts, ` +
  "which is a budget on the run and says nothing about this Feature.";

const text = z.string().refine((value) => value.trim().length > 0, "must not be empty.");

const key = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be lowercase words joined by hyphens, such as \"sign-in\".");

/**
 * A Reference as an Agent writes it: a path, and at most one of a symbol or a
 * line range. Flat, because a structured-output schema carries a flat object
 * to every Agent, and a union only to some.
 */
const ProposedReferenceSchema = z.strictObject({
  path: text,
  symbol: text.optional(),
  lines: z.array(z.number().int().positive()).length(2).optional(),
});

const ProposedChartLinkSchema = z.strictObject({
  ownerPageId: text,
  chartId: z.string().refine(hasStateChartIdFormat, "is not a chart id."),
});

const APPLICABILITY = ["applicable", "not-applicable", "undetermined"] as const;

const ProposedStateChartSchema = z.strictObject({
  applicability: z.enum(APPLICABILITY),
  reason: text,
  /** State charts some Page already holds that show this Feature. Only with `applicable`. */
  linked: z.array(ProposedChartLinkSchema).optional(),
  /** One sentence for each State chart that should be written. Only with `applicable`. */
  toWrite: z.array(text).optional(),
});

/**
 * A Feature the user goes on with. Without `project`, `feature` is the key of
 * a proposed Feature or the id of one the map holds; with it, `project` is
 * another Workspace member's Project id and `feature` the id of its Feature.
 */
const ProposedHandOverSchema = z.strictObject({
  feature: text,
  project: text.optional(),
  transition: ProposedReferenceSchema.optional(),
});

const ProposedFeatureSchema = z.strictObject({
  key,
  name: text,
  userGoal: text,
  actor: text,
  expectedOutcome: text,
  boundary: text,
  nonGoals: z.array(text),
  /** The key of a proposed Feature domain, or the id of one the map holds; null for none. */
  domain: z.string().nullable(),
  evidence: z.array(ProposedReferenceSchema).min(1, "needs at least one Reference."),
  /** Ids of Pages the wiki holds that document this Feature. */
  pages: z.array(text),
  /** One sentence for each Page that should be written for this Feature. */
  pagesToWrite: z.array(text),
  stateChart: ProposedStateChartSchema,
  /** Optional, so that an answer written before hand-overs existed still parses. */
  handsOverTo: z.array(ProposedHandOverSchema).optional(),
});

const ProposedDomainSchema = z.strictObject({
  key,
  name: text,
  /** The key of another proposed Feature domain, or the id of one the map holds; null at the top. */
  parent: z.string().nullable(),
});

const ProposedJudgmentSchema = z.strictObject({
  /** The id of a Feature the map holds whose State chart question is still `undetermined`. */
  featureId: text,
  stateChart: ProposedStateChartSchema,
});

/**
 * New text for a Feature the map holds. Only the fields that are wrong are
 * given. There is no `name`: a Feature is found by its name, so changing one
 * is a rename, which a proposal does not make.
 */
const ProposedCorrectionSchema = z.strictObject({
  /** The id of a Feature the map holds. */
  featureId: text,
  /** What the map says that the source no longer shows, in a sentence a reviewer reads. */
  reason: text,
  userGoal: text.optional(),
  actor: text.optional(),
  expectedOutcome: text.optional(),
  boundary: text.optional(),
  nonGoals: z.array(text).optional(),
  /** The Feature's whole list of hand-overs as it should read, those it keeps included. */
  handsOverTo: z.array(ProposedHandOverSchema).optional(),
});

const CORRECTED_FIELDS = ["userGoal", "actor", "expectedOutcome", "boundary", "nonGoals", "handsOverTo"] as const;

export const MapProposalSchema = z.strictObject({
  /** What the app is, in one or two sentences. Kept only when the wiki has no Feature map yet. */
  appScope: text,
  /** What the Agent examined beyond the evidence it was handed. */
  checkedScope: z.array(text),
  /** What the Agent knows it could not determine. */
  unknowns: z.array(text),
  domains: z.array(ProposedDomainSchema),
  features: z.array(ProposedFeatureSchema),
  judgments: z.array(ProposedJudgmentSchema),
  /** Optional, so that an answer written before corrections existed still parses. */
  corrections: z.array(ProposedCorrectionSchema).optional(),
});

export type MapProposal = z.infer<typeof MapProposalSchema>;
type ProposedFeature = z.infer<typeof ProposedFeatureSchema>;
type ProposedStateChart = z.infer<typeof ProposedStateChartSchema>;
type ProposedHandOver = z.infer<typeof ProposedHandOverSchema>;

/** The other members of a Workspace run, as far as a hand-over may name them. */
export type ProposalWorkspace = {
  /** Approved outgoing Hand-overs in the Workspace overlay, keyed by their Feature ends. */
  heldHandOvers?: ReadonlySet<string>;
  members: readonly {
    name: string;
    projectId: string | null;
    features: readonly { featureId: string; name: string }[];
  }[];
};

/** What a proposal is checked against: the map and the Pages the wiki holds now. */
export type ProposalContext = {
  map: FeatureMap | null;
  /** The ids of the Pages on disk. */
  pageIds: ReadonlySet<string>;
  /** `ownerPageId#chartId` of every State chart a Page on disk holds. */
  chartKeys: ReadonlySet<string>;
  /** Set in a Workspace run: the Features of other projects a hand-over may name. */
  workspace?: ProposalWorkspace;
};

/** The name of another member's Feature the brief listed, with the member's; null when it listed none. */
export function workspaceFeatureName(
  workspace: ProposalWorkspace | undefined,
  projectId: string,
  featureId: string,
): string | null {
  const member = workspace?.members.find((entry) => entry.projectId === projectId);
  const feature = member?.features.find((entry) => entry.featureId === featureId);
  return member && feature ? `${feature.name} (${member.name})` : null;
}

export const chartKey = (ownerPageId: string, chartId: string) => `${ownerPageId}#${chartId}`;

function toAnchor(reference: z.infer<typeof ProposedReferenceSchema>): ReferenceAnchor | string {
  if (reference.symbol !== undefined && reference.lines !== undefined) {
    return `${reference.path}: a Reference names a symbol or a line range, never both.`;
  }
  if (reference.symbol !== undefined) return { kind: "symbol", path: reference.path, symbol: reference.symbol };
  if (reference.lines !== undefined) {
    const [start, end] = reference.lines;
    if (start > end) return `${reference.path}: the line range [${start}, ${end}] ends before it starts.`;
    return { kind: "lines", path: reference.path, lines: [start, end] };
  }
  return { kind: "file", path: reference.path };
}

function chartErrors(at: string, chart: ProposedStateChart, context: ProposalContext): string[] {
  const errors: string[] = [];
  const linked = chart.linked ?? [];
  const toWrite = chart.toWrite ?? [];
  if (chart.applicability !== "applicable" && (linked.length > 0 || toWrite.length > 0)) {
    errors.push(`${at}: only an "applicable" State chart judgment names charts.`);
  }
  for (const link of linked) {
    if (!context.chartKeys.has(chartKey(link.ownerPageId, link.chartId))) {
      errors.push(
        `${at}: no Page with the id ${link.ownerPageId} holds a State chart "${link.chartId}". ` +
          "Name only a chart the prompt lists, or describe one to write in `toWrite`.",
      );
    }
  }
  return errors;
}

/**
 * Problems of one Feature's hand-overs. `self` is the key or the id of the
 * Feature that hands over; `resolvesFeature` knows the keys and ids of this map.
 */
function handOverErrors(
  at: string,
  self: string,
  handsOverTo: readonly ProposedHandOver[],
  resolvesFeature: (name: string) => boolean,
  context: ProposalContext,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  handsOverTo.forEach((entry, i) => {
    const where = `${at}.handsOverTo[${i}]`;
    const key = `${entry.project ?? ""}/${entry.feature}`;
    if (seen.has(key)) errors.push(`${where}: names the same Feature more than once.`);
    seen.add(key);
    if (entry.project === undefined) {
      if (entry.feature === self) errors.push(`${where}: a Feature does not hand over to itself.`);
      else if (!resolvesFeature(entry.feature)) {
        errors.push(`${where}.feature: "${entry.feature}" is neither a proposed key nor a Feature id of the map.`);
      }
      return;
    }
    if (!context.workspace) {
      errors.push(`${where}.project: only a Workspace run names another project. Leave \`project\` out.`);
    } else if (context.map?.features.find(({ featureId }) => featureId === self)?.handsOverTo.some(
      (held) => "projectId" in held && held.projectId === entry.project && held.featureId === entry.feature,
    )) {
      // A correction supplies the whole local list, even when a target was omitted from this brief.
      return;
    } else if (context.workspace.heldHandOvers?.has(JSON.stringify([self, entry.project, entry.feature]))) {
      errors.push(`${where}: this Hand-over is already held by the Workspace. Leave it out of the correction.`);
    } else if (workspaceFeatureName(context.workspace, entry.project, entry.feature) === null) {
      errors.push(
        `${where}: no other project of this Workspace lists a Feature ${entry.feature} under the Project id ${entry.project}. ` +
          "Name only a Project id and a Feature id the prompt lists.",
      );
    }
  });
  return errors;
}

/** Keys are local to the answer. Compare the path of domain names, even
 * when the Agent has proposed an existing domain under a new key. */
function compareFeatures(proposal: MapProposal, map: FeatureMap | null) {
  const domains = new Map<string, { name: string; parent: string | null }>();
  for (const domain of map?.featureDomains ?? []) {
    domains.set(domain.domainId, { name: domain.name, parent: domain.parentDomainId });
  }
  for (const domain of proposal.domains) domains.set(domain.key, domain);
  function domainOf(key: string | null) {
    const names: string[] = [];
    const seen = new Set<string>();
    while (key && !seen.has(key)) {
      seen.add(key);
      const domain = domains.get(key);
      if (!domain) break;
      names.unshift(domain.name);
      key = domain.parent;
    }
    return names.join(" › ");
  }
  const references = (anchors: ReferenceAnchor[]) =>
    [...new Set(anchors.map(referenceUnitKey))].sort().join("\n");
  // A reviewer can decline corrections individually. Check the held and corrected goals.
  const corrections = new Map((proposal.corrections ?? []).map((change) => [change.featureId, change.userGoal]));
  const known = (map?.features ?? []).map((feature) => ({
    id: String(feature.featureId), existing: true, name: feature.name, domain: domainOf(feature.domainId),
    goals: [feature.userGoal, corrections.get(feature.featureId) ?? ""].map(normalizedTitle),
    evidence: references(feature.evidence.map((entry) => entry.reference)),
  }));
  const errors: string[] = [];
  const similar: SimilarFeature[] = [];
  proposal.features.forEach((feature, i) => {
    const domain = domainOf(feature.domain);
    const goal = normalizedTitle(feature.userGoal);
    const evidence = references(feature.evidence.flatMap((reference) => {
      const anchor = toAnchor(reference);
      return typeof anchor === "string" ? [] : [anchor];
    }));
    const name = normalizedTitle(feature.name);
    for (const other of known) {
      const sameName = name === normalizedTitle(other.name);
      const sameGoal = other.goals.includes(goal);
      const sameDomain = !domain || !other.domain || normalizedTitle(domain) === normalizedTitle(other.domain);
      if (sameName && sameGoal && sameDomain) {
        const reason = other.existing
          ? `the map already holds a Feature named "${feature.name}" (${other.id}). Use that id.`
          : `"${feature.key}" duplicates "${other.id}". Keep one key and update its Hand-overs.`;
        errors.push(`features[${i}].name: ${reason}`);
        continue;
      }
      if (!sameName && !(sameGoal && evidence && evidence === other.evidence)) continue;
      const label = (name: string, domain: string, id: string) => `“${name}” (${domain || "no domain"}, ${id})`;
      similar.push({
        item: addedItem(feature.key),
        ...(!other.existing && { other: addedItem(other.id) }),
        message: `${label(feature.name, domain, feature.key)} and ${label(other.name, other.domain, other.id)} share ${sameName ? "a name" : "a goal and evidence"}.`,
      });
    }
    known.push({ id: feature.key, existing: false, name: feature.name, domain, goals: [goal], evidence });
  });
  return { errors, similar };
}

/**
 * What the shape cannot say: keys are unique, every name resolves to
 * something the answer or the wiki holds, and nothing the map already has is
 * proposed again. An error here goes back to the Agent for its one retry.
 */
export function proposalErrors(proposal: MapProposal, context: ProposalContext): string[] {
  const errors: string[] = [];
  const existingDomains = new Set<string>(context.map?.featureDomains.map((domain) => domain.domainId) ?? []);
  const existingFeatures = new Map<string, Feature>(
    context.map?.features.map((feature) => [feature.featureId, feature]) ?? [],
  );
  errors.push(...compareFeatures(proposal, context.map).errors);

  const domainKeys = new Set<string>();
  proposal.domains.forEach((domain, i) => {
    if (domainKeys.has(domain.key)) errors.push(`domains[${i}].key: "${domain.key}" is used more than once.`);
    domainKeys.add(domain.key);
  });
  const resolvesDomain = (name: string) => domainKeys.has(name) || existingDomains.has(name);
  proposal.domains.forEach((domain, i) => {
    if (domain.parent === domain.key) errors.push(`domains[${i}].parent: a Feature domain cannot sit inside itself.`);
    else if (domain.parent !== null && !resolvesDomain(domain.parent)) {
      errors.push(`domains[${i}].parent: "${domain.parent}" is neither a proposed key nor a Feature domain id of the map.`);
    }
  });

  const featureKeys = new Set<string>();
  proposal.features.forEach((feature, i) => {
    const at = `features[${i}]`;
    if (featureKeys.has(feature.key)) errors.push(`${at}.key: "${feature.key}" is used more than once.`);
    featureKeys.add(feature.key);
    if (feature.domain !== null && !resolvesDomain(feature.domain)) {
      errors.push(`${at}.domain: "${feature.domain}" is neither a proposed key nor a Feature domain id of the map.`);
    }
    feature.evidence.forEach((reference, j) => {
      const anchor = toAnchor(reference);
      if (typeof anchor === "string") errors.push(`${at}.evidence[${j}]: ${anchor}`);
    });
    feature.pages.forEach((pageId, j) => {
      if (!context.pageIds.has(pageId)) {
        errors.push(
          `${at}.pages[${j}]: the wiki holds no Page with the id ${pageId}. ` +
            "Name only a Page id the prompt lists, or describe a Page to write in `pagesToWrite`.",
        );
      }
    });
    errors.push(...chartErrors(`${at}.stateChart`, feature.stateChart, context));
  });
  const resolvesFeature = (name: string) => featureKeys.has(name) || existingFeatures.has(name);
  proposal.features.forEach((feature, i) => {
    errors.push(...handOverErrors(`features[${i}]`, feature.key, feature.handsOverTo ?? [], resolvesFeature, context));
  });

  const judged = new Set<string>();
  proposal.judgments.forEach((judgment, i) => {
    const at = `judgments[${i}]`;
    const feature = existingFeatures.get(judgment.featureId);
    if (!feature) {
      errors.push(`${at}.featureId: the map holds no Feature with the id ${judgment.featureId}.`);
    } else if (feature.stateCharts.applicability !== "undetermined") {
      errors.push(`${at}.featureId: ${judgment.featureId} is already judged. Judge only a Feature listed as undetermined.`);
    }
    if (judged.has(judgment.featureId)) errors.push(`${at}.featureId: ${judgment.featureId} is judged more than once.`);
    judged.add(judgment.featureId);
    errors.push(...chartErrors(`${at}.stateChart`, judgment.stateChart, context));
  });

  const corrected = new Set<string>();
  (proposal.corrections ?? []).forEach((correction, i) => {
    const at = `corrections[${i}]`;
    if (!existingFeatures.has(correction.featureId)) {
      errors.push(`${at}.featureId: the map holds no Feature with the id ${correction.featureId}.`);
    }
    if (corrected.has(correction.featureId)) {
      errors.push(`${at}.featureId: ${correction.featureId} is corrected more than once.`);
    }
    corrected.add(correction.featureId);
    if (CORRECTED_FIELDS.every((field) => correction[field] === undefined)) {
      errors.push(`${at}: names no field to correct. Give the new text of at least one field.`);
    }
    errors.push(...handOverErrors(at, correction.featureId, correction.handsOverTo ?? [], resolvesFeature, context));
  });

  return errors;
}

/** A Reference the proposal named that does not resolve in the source, and why. */
export type DroppedReference = { feature: string; reference: string; reason: string };

/** A Feature the proposal named that is not proposed for writing, and why. */
export type DroppedFeature = { key: string; name: string; reason: string };

/** A State chart question the proposal answers for a Feature the map holds. */
export type ProposedJudgment = {
  featureId: string;
  name: string;
  applicability: (typeof APPLICABILITY)[number];
  reason: string;
};

/** Text of a Feature the map holds that the proposal replaces, and why. */
export type ProposedCorrection = { featureId: string; name: string; reason: string };

/** What the budget did to the State charts a proposal asked to have written. */
export type ChartBudgetRecord = {
  limit: number;
  /** Charts the proposal keeps as `pending` links. */
  proposed: number;
  /** Features whose chart the budget put off. Each stays `undetermined`. */
  deferred: string[];
};

/** A proposal as a person reviews it, and the draft that writes it. */
export type MapProposalReview = {
  /** The whole map as it reads once the proposal is written. */
  draft: FeatureMapDraft;
  /**
   * What the draft adds, changes and removes in the map it was built on:
   * what a reviewer is shown, computed from the draft an approval writes.
   */
  diff: MapDiff;
  /** The keys of the Features the proposal adds, in draft order. */
  addedFeatures: string[];
  similar?: SimilarFeature[];
  judgments: ProposedJudgment[];
  corrections: ProposedCorrection[];
  droppedReferences: DroppedReference[];
  droppedFeatures: DroppedFeature[];
  chartBudget: ChartBudgetRecord;
};

/** Whether a Reference resolves in the source. A scanned transition can return its canonical path. */
export type ResolveReference = (
  reference: ReferenceAnchor,
) => Promise<{ ok: true; path?: string } | { ok: false; reason: string }>;

const merged = (held: readonly string[], added: readonly string[]): string[] => {
  const seen = new Set(held.map((entry) => entry.trim().toLowerCase()));
  const out = [...held];
  for (const entry of added) {
    const norm = entry.trim().toLowerCase();
    if (norm.length === 0 || seen.has(norm)) continue;
    seen.add(norm);
    out.push(entry.trim());
  }
  return out;
};

/**
 * Turn a proposal that passed {@link proposalErrors} into the draft that
 * writes it and the record a person reviews.
 *
 * A Reference that does not resolve is dropped and reported, and a Feature
 * left with none is not proposed: a Feature is asserted only on evidence.
 * State charts to write are kept as `pending` links up to
 * {@link STATE_CHART_BUDGET}, in the order the proposal names them.
 */
export async function reviewProposal(input: {
  proposal: MapProposal;
  context: ProposalContext;
  /** What CodeWiki itself examined, and the limits of that, from the evidence collection. */
  collected: { checked: readonly string[]; limits: readonly string[] };
  resolve: ResolveReference;
  resolveTransition?: ResolveReference;
}): Promise<MapProposalReview> {
  const { proposal, context } = input;
  const draft = context.map ? draftOfMap(context.map) : emptyDraft(proposal.appScope.trim());
  draft.checkedScope = merged(draft.checkedScope, [...input.collected.checked, ...proposal.checkedScope]);
  draft.unknowns = merged(draft.unknowns, [...proposal.unknowns, ...input.collected.limits]);

  const proposedDomains = new Set(proposal.domains.map((domain) => domain.key));
  const domainRef = (name: string | null): DraftDomainRef | null =>
    name === null
      ? null
      : proposedDomains.has(name)
        ? { kind: "new", key: name }
        : { kind: "existing", domainId: name as never };

  const droppedReferences: DroppedReference[] = [];
  const droppedFeatures: DroppedFeature[] = [];
  const budget: ChartBudgetRecord = { limit: STATE_CHART_BUDGET, proposed: 0, deferred: [] };

  /** The State chart field of a draft Feature, with the budget applied to what is still to write. */
  const stateCharts = (name: string, chart: ProposedStateChart): DraftFeature["stateCharts"] => {
    if (chart.applicability !== "applicable") {
      return { applicability: chart.applicability, reason: chart.reason.trim() };
    }
    const linked = (chart.linked ?? []).map((link) => ({
      state: "linked" as const,
      ownerPageId: link.ownerPageId as never,
      chartId: link.chartId,
    }));
    const room = Math.max(0, STATE_CHART_BUDGET - budget.proposed);
    const toWrite = (chart.toWrite ?? []).slice(0, room);
    budget.proposed += toWrite.length;
    if (linked.length === 0 && toWrite.length === 0 && (chart.toWrite ?? []).length > 0) {
      budget.deferred.push(name);
      return { applicability: "undetermined", reason: BUDGET_REASON };
    }
    return {
      applicability: "applicable",
      reason: chart.reason.trim(),
      links: [...linked, ...toWrite.map((description) => ({ state: "pending" as const, description: description.trim() }))],
    };
  };

  /** A proposed hand-over in the draft's terms; null for one to a Feature left out of the draft. */
  const keptKeys = new Set<string>();
  const handOver = async (feature: DraftFeature, entry: ProposedHandOver): Promise<DraftHandOver | null> => {
    if (entry.project !== undefined) {
      const end = { projectId: entry.project as never, featureId: entry.feature as never };
      if (feature.handsOverTo.some((held) => "projectId" in held && held.projectId === entry.project && held.featureId === entry.feature)) {
        return end;
      }
      const anchor = entry.transition ? toAnchor(entry.transition) : null;
      let reason = "A separate local symbol or line range is required.";
      if (anchor && typeof anchor !== "string" && anchor.kind !== "file" && input.resolveTransition) {
        const result = await input.resolveTransition(anchor);
        if (result.ok) return { ...end, transition: { ...anchor, path: result.path ?? anchor.path } };
        reason = result.reason;
      }
      const target = workspaceFeatureName(context.workspace, entry.project, entry.feature) ?? entry.feature;
      draft.unknowns = merged(draft.unknowns, [
        `Hand-over from ${feature.name} to ${target} remains unknown. ${reason}`,
      ]);
      return null;
    }
    if (proposal.features.some((feature) => feature.key === entry.feature)) {
      return keptKeys.has(entry.feature) ? { feature: { kind: "new", key: entry.feature } } : null;
    }
    return { feature: { kind: "existing", featureId: entry.feature as never } };
  };
  const handsOver = async (feature: DraftFeature, entries: readonly ProposedHandOver[]): Promise<DraftHandOver[]> => {
    const out: DraftHandOver[] = [];
    for (const entry of entries) {
      const resolved = await handOver(feature, entry);
      if (resolved) out.push(resolved);
    }
    return out;
  };

  const added: DraftFeature[] = [];
  for (const feature of proposal.features) {
    const evidence: ReferenceAnchor[] = [];
    const seen = new Set<string>();
    for (const proposed of feature.evidence) {
      const anchor = toAnchor(proposed);
      if (typeof anchor === "string") continue;
      const unit = referenceUnitKey(anchor);
      if (seen.has(unit)) continue;
      seen.add(unit);
      const resolved = await input.resolve(anchor);
      if (resolved.ok) evidence.push(anchor);
      else droppedReferences.push({ feature: feature.name, reference: unit, reason: resolved.reason });
    }
    if (evidence.length === 0) {
      droppedFeatures.push({
        key: feature.key,
        name: feature.name,
        reason: "None of its References resolves in the source, and a Feature is asserted only on evidence.",
      });
      continue;
    }
    added.push(draftFeature(feature, evidence, domainRef(feature.domain), stateCharts(feature.name, feature.stateChart)));
    keptKeys.add(feature.key);
  }
  // Which Features stay is known only now, so a hand-over to one dropped for
  // want of evidence is left out along with it.
  for (const feature of added) {
    const proposed = proposal.features.find((entry) => feature.ref.kind === "new" && entry.key === feature.ref.key);
    feature.handsOverTo = await handsOver(feature, proposed?.handsOverTo ?? []);
  }

  // A proposed Feature domain is written only if something sits inside it.
  const usedDomains = new Set<string>();
  const keep = (name: string | null) => {
    while (name !== null && proposedDomains.has(name) && !usedDomains.has(name)) {
      usedDomains.add(name);
      name = proposal.domains.find((domain) => domain.key === name)?.parent ?? null;
    }
  };
  for (const feature of proposal.features) {
    if (added.some((kept) => kept.ref.kind === "new" && kept.ref.key === feature.key)) keep(feature.domain);
  }
  for (const domain of proposal.domains) {
    if (!usedDomains.has(domain.key)) continue;
    draft.featureDomains.push({
      ref: { kind: "new", key: domain.key },
      name: domain.name.trim(),
      parent: domainRef(domain.parent),
    });
  }
  draft.features.push(...added);

  const judgments: ProposedJudgment[] = [];
  for (const judgment of proposal.judgments) {
    const held = draft.features.find(
      (feature) => feature.ref.kind === "existing" && feature.ref.featureId === judgment.featureId,
    );
    if (!held) continue;
    held.stateCharts = stateCharts(held.name, judgment.stateChart);
    // A judgment is made on the Feature's evidence, so the write captures it
    // again: a Feature that was recorded by hand gets its first capture here.
    held.verify = true;
    judgments.push({
      featureId: judgment.featureId,
      name: held.name,
      applicability: held.stateCharts.applicability,
      reason: held.stateCharts.reason,
    });
  }

  const corrections: ProposedCorrection[] = [];
  for (const correction of proposal.corrections ?? []) {
    const held = draft.features.find(
      (feature) => feature.ref.kind === "existing" && feature.ref.featureId === correction.featureId,
    );
    if (!held) continue;
    const updated = {
      ...held,
      userGoal: correction.userGoal?.trim() ?? held.userGoal,
      actor: correction.actor?.trim() ?? held.actor,
      expectedOutcome: correction.expectedOutcome?.trim() ?? held.expectedOutcome,
      boundary: correction.boundary?.trim() ?? held.boundary,
      nonGoals: correction.nonGoals?.map((entry) => entry.trim()) ?? held.nonGoals,
    };
    if (correction.handsOverTo !== undefined) {
      const links = await handsOver(held, correction.handsOverTo);
      // A list containing only unsupported suggestions is not a request to clear held links.
      if (links.length > 0 || !correction.handsOverTo.some((entry) => entry.project !== undefined)) updated.handsOverTo = links;
    }
    // Unknowns can change even when the correction left the Feature untouched.
    if (CORRECTED_FIELDS.every((field) => JSON.stringify(updated[field]) === JSON.stringify(held[field]))) continue;
    Object.assign(held, updated, { verify: true });
    corrections.push({ featureId: correction.featureId, name: held.name, reason: correction.reason.trim() });
  }

  // Evidence with no capture and no reason was never captured: the map was
  // recorded before CodeWiki captured evidence. A map run is where the map is
  // reviewed and written, so such a Feature gets its first capture with it,
  // and the review lists it. Evidence that says why it is not captured was
  // tried before and stays as it is.
  for (const feature of context.map?.features ?? []) {
    const neverCaptured = feature.evidence.some(
      (entry) => entry.capture.state === "uncaptured" && entry.capture.reason === undefined,
    );
    if (!neverCaptured) continue;
    const held = draft.features.find(
      (entry) => entry.ref.kind === "existing" && entry.ref.featureId === feature.featureId,
    );
    if (held) held.verify = true;
  }

  draft.unknowns = activeUnknowns(draft.unknowns, context.map?.unknownReviews);
  const keptItems = new Set([...keptKeys].map(addedItem));
  const similar = compareFeatures(proposal, context.map).similar.filter(({ item, other }) =>
    keptItems.has(item) && (!other || keptItems.has(other)));
  return {
    draft,
    ...(similar.length > 0 && { similar }),
    diff: diffFeatureMap(context.map, draft, (projectId, featureId) =>
      workspaceFeatureName(context.workspace, projectId, featureId),
    ),
    addedFeatures: added.map((feature) => (feature.ref.kind === "new" ? feature.ref.key : "")),
    judgments,
    corrections,
    droppedReferences,
    droppedFeatures,
    chartBudget: budget,
  };
}

function draftFeature(
  feature: ProposedFeature,
  evidence: ReferenceAnchor[],
  domain: DraftDomainRef | null,
  stateCharts: DraftFeature["stateCharts"],
): DraftFeature {
  return {
    ref: { kind: "new", key: feature.key },
    name: feature.name.trim(),
    userGoal: feature.userGoal.trim(),
    actor: feature.actor.trim(),
    expectedOutcome: feature.expectedOutcome.trim(),
    boundary: feature.boundary.trim(),
    nonGoals: feature.nonGoals.map((entry) => entry.trim()),
    domain,
    evidence,
    pages: [
      ...feature.pages.map((pageId) => ({ state: "linked" as const, pageId: pageId as never })),
      ...feature.pagesToWrite.map((description) => ({ state: "pending" as const, description: description.trim() })),
    ],
    stateCharts,
    handsOverTo: [],
    // New to the map, so the integrator captures every Reference it cites.
    verify: true,
    replaces: [],
  };
}
