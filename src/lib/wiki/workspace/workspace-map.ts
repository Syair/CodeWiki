/**
 * A **Workspace**'s Feature map: every member's Features on one map, with
 * every **Hand-over** between two of them drawn from one Feature to the
 * other, inside one member or across two. Each member is a frame of its
 * Features that a hand-over joins; its Features with no hand-over are one
 * "+N" box in its frame, so every Feature is somewhere on it. Selecting a
 * Feature lights the whole path through it, across members, and says where
 * its user goes on to and comes from.
 *
 * Derived from the members' own maps on every ask and stored nowhere: each
 * member keeps its own `feature-map.json`, and a change to the map is made
 * there. A member is on the map only by its **Project id**, the name a
 * hand-over gives another project; a member with none, or whose map cannot be
 * read, is a named gap. Free of Node imports and asks no **Agent**.
 */

import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { appLayer, NO_DOMAIN, type DomainKey } from "@/lib/wiki/feature-map/layers";
import { domainPath, findFeature } from "@/lib/wiki/feature-map/outline";
import type { Feature, FeatureDomain, FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { WorkspaceMapPlace } from "./map-url";

/** A member as the map reads it: its map, or why it has none to draw. */
export type MapMember = {
  identity: string;
  name: string;
  projectId: ProjectId | null;
  map: FeatureMap | null;
  /** Why it has no Features on the map, in the reader's words; null when it has. */
  note: string | null;
};

/** A Feature of one member, named as the map shows it anywhere. */
export type WorkspaceFeature = { projectId: ProjectId; featureId: FeatureId; name: string; memberName: string };

/** One hand-over the map draws: the user who finishes `from` goes on with `to`. */
export type WorkspaceHandOver = { from: WorkspaceFeature; to: WorkspaceFeature; unverified: boolean };

/** A hand-over the map cannot draw, because its target is not a Feature it holds. */
export type HandOverGap = {
  from: WorkspaceFeature;
  projectId: ProjectId;
  featureId: FeatureId;
  /** Why, in the reader's words. */
  reason: string;
  unverified: boolean;
};

export const frameNodeId = (identity: string) => `frame:${identity}`;
export const noteNodeId = (identity: string) => `note:${identity}`;
export const aloneNodeId = (identity: string) => `alone:${identity}`;
export const featureNodeId = (projectId: string, featureId: string) => `feature:${projectId}/${featureId}`;

/** A Feature's box: its name, and the top-level Feature domain it sits in, null for none. */
export type WorkspaceFeatureBox = {
  id: string;
  projectId: ProjectId;
  featureId: FeatureId;
  name: string;
  domainName: string | null;
};

/** One member's frame. */
export type WorkspaceFrame = {
  identity: string;
  name: string;
  /** Null for a member that is not on the map; `note` then says why. */
  projectId: ProjectId | null;
  note: string | null;
  /** Its Features that a drawn hand-over joins, in its map's order. */
  features: WorkspaceFeatureBox[];
  /** Its Features with no hand-over on the map, in its map's order: one "+N" box. */
  alone: WorkspaceFeatureBox[];
};

/** One hand-over, drawn from one Feature's box to the other's. */
export type WorkspaceArrow = {
  id: string;
  from: string;
  to: string;
  handOver: WorkspaceHandOver;
  /** True when its two Features are of two members. */
  acrossMembers: boolean;
};

export type WorkspaceOverview = { frames: WorkspaceFrame[]; arrows: WorkspaceArrow[] };

/** One end of a selected Feature's hand-over: a Feature on the map, or a gap that says why it is not. */
export type SelectedEnd =
  | { kind: "feature"; feature: WorkspaceFeature; unverified: boolean }
  | { kind: "gap"; featureId: FeatureId; reason: string; unverified: boolean };

export type WorkspaceSelection = {
  projectId: ProjectId;
  memberName: string;
  feature: Feature;
  /** The Feature domains around it in its own map, outermost first. */
  domains: FeatureDomain[];
  goesTo: SelectedEnd[];
  reachedFrom: WorkspaceFeature[];
};

/** The place a URL names, as the map holds it now: a Feature selected, or none. */
export type WorkspaceMapStop = {
  selection: WorkspaceSelection | null;
  /** What the URL named that the map does not hold now; null when it named nothing more. */
  missing: string | null;
};

type Drawn = {
  identity: string;
  name: string;
  projectId: ProjectId;
  map: FeatureMap;
  domains: { key: DomainKey; name: string; featureIds: FeatureId[] }[];
  /** The top-level Feature domain each Feature sits in, at any depth. */
  topOf: Map<string, DomainKey>;
};

/** The Workspace's members and every hand-over between their Features, read once per request. */
export type WorkspaceMapModel = {
  members: MapMember[];
  /** The members on the map, in the Workspace's order. */
  drawn: Drawn[];
  handOvers: WorkspaceHandOver[];
  gaps: HandOverGap[];
};

function featureOf(member: Drawn, feature: Feature): WorkspaceFeature {
  return { projectId: member.projectId, featureId: feature.featureId, name: feature.name, memberName: member.name };
}

/**
 * The map's members and hand-overs. A member whose Project id another member
 * already has is a gap: two checkouts of one project cannot both answer a
 * hand-over to it.
 */
export function workspaceMapModel(members: readonly MapMember[]): WorkspaceMapModel {
  const drawn: Drawn[] = [];
  const byProject = new Map<string, Drawn>();
  const noted = members.map((member): MapMember => {
    if (member.note !== null || member.projectId === null || member.map === null) return member;
    const twin = byProject.get(member.projectId);
    if (twin) return { ...member, note: `${twin.name} has the same Project id, and is on the map in its place.` };
    const domains = appLayer(member.map).domains.map(({ key, name, featureIds }) => ({ key, name, featureIds }));
    const topOf = new Map(domains.flatMap((domain) => domain.featureIds.map((id) => [id as string, domain.key] as const)));
    const entry: Drawn = { identity: member.identity, name: member.name, projectId: member.projectId, map: member.map, domains, topOf };
    drawn.push(entry);
    byProject.set(member.projectId, entry);
    return member;
  });

  const handOvers: WorkspaceHandOver[] = [];
  const gaps: HandOverGap[] = [];
  for (const member of drawn) {
    for (const feature of member.map.features) {
      for (const entry of feature.handsOverTo) {
        const projectId = "projectId" in entry ? entry.projectId : member.projectId;
        const unverified = "projectId" in entry && entry.unverified === true;
        const from = featureOf(member, feature);
        const to = byProject.get(projectId);
        const target = to ? findFeature(to.map, entry.featureId) : null;
        if (!to || !target) {
          const named = noted.find((other) => other.projectId === projectId);
          const reason = to
            ? `${to.name}'s Feature map does not hold it now.`
            : named
              ? `${named.name} is not on this map: ${named.note ?? "its Feature map cannot be read."}`
              : "Its project is not a member of this Workspace.";
          gaps.push({ from, projectId, featureId: entry.featureId, reason, unverified });
          continue;
        }
        if (to === member && target.featureId === feature.featureId) continue;
        handOvers.push({ from, to: featureOf(to, target), unverified });
      }
    }
  }
  return { members: noted, drawn, handOvers, gaps };
}

function find(model: WorkspaceMapModel, projectId: string): Drawn | null {
  return model.drawn.find((member) => member.projectId === projectId) ?? null;
}

/** Every member's frame of Features, and every hand-over the map draws. */
export function workspaceOverview(model: WorkspaceMapModel): WorkspaceOverview {
  const joined = new Set(
    model.handOvers.flatMap(({ from, to }) => [featureNodeId(from.projectId, from.featureId), featureNodeId(to.projectId, to.featureId)]),
  );
  const frames = model.members.map((member): WorkspaceFrame => {
    const entry = model.drawn.find((drawn) => drawn.identity === member.identity);
    if (!entry) return { identity: member.identity, name: member.name, projectId: null, note: member.note, features: [], alone: [] };
    const domainNames = new Map(entry.domains.map((domain) => [domain.key, domain.name]));
    const boxes = entry.map.features.map((feature): WorkspaceFeatureBox => {
      const key = entry.topOf.get(feature.featureId);
      return {
        id: featureNodeId(entry.projectId, feature.featureId),
        projectId: entry.projectId,
        featureId: feature.featureId,
        name: feature.name,
        domainName: key === undefined || key === NO_DOMAIN ? null : (domainNames.get(key) ?? null),
      };
    });
    return {
      identity: entry.identity,
      name: entry.name,
      projectId: entry.projectId,
      note: boxes.length === 0 ? "Its Feature map holds no Feature." : null,
      features: boxes.filter((box) => joined.has(box.id)),
      alone: boxes.filter((box) => !joined.has(box.id)),
    };
  });
  return {
    frames,
    arrows: model.handOvers.map((handOver, index) => ({
      id: `hand-over:${index}`,
      from: featureNodeId(handOver.from.projectId, handOver.from.featureId),
      to: featureNodeId(handOver.to.projectId, handOver.to.featureId),
      handOver,
      acrossMembers: handOver.from.projectId !== handOver.to.projectId,
    })),
  };
}

/** A Feature of one member, with where its user goes on to and comes from on the whole map. */
export function workspaceSelection(
  model: WorkspaceMapModel,
  projectId: ProjectId,
  featureId: FeatureId,
): WorkspaceSelection | null {
  const member = find(model, projectId);
  const feature = member ? findFeature(member.map, featureId) : null;
  if (!member || !feature) return null;
  const isIt = (end: WorkspaceFeature) => end.projectId === projectId && end.featureId === feature.featureId;
  return {
    projectId,
    memberName: member.name,
    feature,
    domains: domainPath(member.map, feature),
    goesTo: [
      ...model.handOvers
        .filter((handOver) => isIt(handOver.from))
        .map((handOver): SelectedEnd => ({ kind: "feature", feature: handOver.to, unverified: handOver.unverified })),
      ...model.gaps
        .filter((gap) => isIt(gap.from))
        .map((gap): SelectedEnd => ({ kind: "gap", featureId: gap.featureId, reason: gap.reason, unverified: gap.unverified })),
    ],
    reachedFrom: model.handOvers.filter((handOver) => isIt(handOver.to)).map((handOver) => handOver.from),
  };
}

/**
 * Where a URL's place lands on the map now: the Feature it selects, or none
 * with what it could not find, for a member or a Feature the map does not
 * hold.
 */
export function workspaceMapStop(model: WorkspaceMapModel, place: WorkspaceMapPlace): WorkspaceMapStop {
  const { member: projectId, feature: featureId } = place;
  if (projectId === null || featureId === null) return { selection: null, missing: null };
  const member = find(model, projectId);
  if (!member) {
    const named = model.members.find((entry) => entry.projectId === projectId);
    return {
      selection: null,
      missing: named
        ? `${named.name} is not on this map: ${named.note ?? "its Feature map cannot be read."}`
        : "That project is not a member of this Workspace.",
    };
  }
  const selection = workspaceSelection(model, projectId, featureId);
  return selection ? { selection, missing: null } : { selection: null, missing: `${member.name}'s Feature map does not hold that Feature now.` };
}
