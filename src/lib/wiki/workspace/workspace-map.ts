/**
 * A **Workspace**'s Feature map: every member's Features on one map, with the
 * **Hand-over**s between them, inside one member and across members alike.
 * It opens level by level, as a member's own Feature map does:
 *
 * - The first level is each member as a frame of its top-level Feature
 *   domains. An arrow between two boxes stands for every hand-over from the
 *   Features of one to those of the other, in one member or across two.
 * - The second level is one member's top-level Feature domain as its
 *   Features, at any depth. A hand-over to or from a Feature outside it joins
 *   that Feature's box to the outside Feature's top-level domain, at the
 *   edge, named with its member when that is another one.
 * - A Feature selected opens the second level of its top-level Feature
 *   domain, with where it hands over to and where it is reached from.
 *
 * Derived from the members' own maps on every ask and stored nowhere: each
 * member keeps its own `feature-map.json`, and a change to the map is made
 * there. A member is on the map only by its **Project id**, the name a
 * hand-over gives another project; a member with none, or whose map cannot be
 * read, is a named gap. Free of Node imports and asks no **Agent**.
 */

import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { appLayer, type DomainKey } from "@/lib/wiki/feature-map/layers";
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
export const domainNodeId = (projectId: string, key: string) => `domain:${projectId}/${key}`;
export const featureNodeId = (projectId: string, featureId: string) => `feature:${projectId}/${featureId}`;

/** A top-level Feature domain's box on the first level. */
export type WorkspaceDomainBox = {
  id: string;
  projectId: ProjectId;
  key: DomainKey;
  name: string;
  features: number;
  /** Hand-overs whose two Features are both in it, at any depth. */
  handOversInside: number;
};

/** One member's frame on the first level. */
export type WorkspaceFrame = {
  identity: string;
  name: string;
  /** Null for a member that is not on the map; `note` then says why. */
  projectId: ProjectId | null;
  note: string | null;
  domains: WorkspaceDomainBox[];
};

/** Every hand-over from one box to another, in the members' and the maps' order. */
export type WorkspaceArrow = {
  id: string;
  from: string;
  to: string;
  /** Never empty. */
  handOvers: WorkspaceHandOver[];
  /** True when its two ends are Features of two members. */
  acrossMembers: boolean;
};

export type WorkspaceLevel = { frames: WorkspaceFrame[]; arrows: WorkspaceArrow[] };

/** A Feature's box on the second level. */
export type WorkspaceFeatureBox = { id: string; projectId: ProjectId; featureId: FeatureId; name: string };

/** Another top-level Feature domain at the second level's edge, in this member or another. */
export type WorkspaceEdgeBox = {
  id: string;
  projectId: ProjectId;
  key: DomainKey;
  name: string;
  memberName: string;
  /** True when it is a Feature domain of another member. */
  otherMember: boolean;
};

export type WorkspaceDomainArrow = WorkspaceArrow & {
  /** True when one end is an edge box: the arrow is then labelled with the Feature at that end. */
  crosses: boolean;
};

export type WorkspaceDomainLevel = {
  projectId: ProjectId;
  memberName: string;
  key: DomainKey;
  name: string;
  /** Its Features at any depth that a drawn hand-over joins, in the map's order. */
  features: WorkspaceFeatureBox[];
  /** Its Features at any depth with no hand-over on the map, in the map's order. */
  alone: WorkspaceFeatureBox[];
  /** The other top-level Feature domains a hand-over reaches, either way, in the first level's order. */
  others: WorkspaceEdgeBox[];
  arrows: WorkspaceDomainArrow[];
};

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

/** The place a URL names, as the map holds it now: a level that is not on the map opens the one above. */
export type WorkspaceMapStop =
  | { level: "workspace"; missing: string | null }
  | { level: "domain"; domain: WorkspaceDomainLevel; selection: WorkspaceSelection | null };

type Drawn = {
  identity: string;
  name: string;
  projectId: ProjectId;
  map: FeatureMap;
  domains: { key: DomainKey; name: string; featureIds: FeatureId[] }[];
  /** The top-level Feature domain each Feature sits in, at any depth. */
  topOf: Map<string, DomainKey>;
};

/** Every hand-over of the Workspace and its members, read once for every level. */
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

/** The box of the first level a Feature sits in. */
function topBox(model: WorkspaceMapModel, end: WorkspaceFeature): string | null {
  const key = find(model, end.projectId)?.topOf.get(end.featureId);
  return key === undefined ? null : domainNodeId(end.projectId, key);
}

/** The first level: each member's frame of top-level Feature domains, and the hand-overs between them. */
export function workspaceLevel(model: WorkspaceMapModel): WorkspaceLevel {
  const inside = new Map<string, number>();
  const arrows = new Map<string, WorkspaceArrow>();
  for (const handOver of model.handOvers) {
    const [from, to] = [topBox(model, handOver.from), topBox(model, handOver.to)];
    if (from === null || to === null) continue;
    if (from === to) {
      inside.set(from, (inside.get(from) ?? 0) + 1);
      continue;
    }
    const id = `${from}>${to}`;
    const arrow = arrows.get(id);
    if (arrow) arrow.handOvers.push(handOver);
    else {
      const acrossMembers = handOver.from.projectId !== handOver.to.projectId;
      arrows.set(id, { id, from, to, handOvers: [handOver], acrossMembers });
    }
  }
  const frames = model.members.map((member): WorkspaceFrame => {
    const entry = model.drawn.find((drawn) => drawn.identity === member.identity);
    if (!entry) return { identity: member.identity, name: member.name, projectId: null, note: member.note, domains: [] };
    return {
      identity: entry.identity,
      name: entry.name,
      projectId: entry.projectId,
      note: entry.domains.length === 0 ? "Its Feature map holds no Feature." : null,
      domains: entry.domains.map((domain) => {
        const id = domainNodeId(entry.projectId, domain.key);
        return {
          id,
          projectId: entry.projectId,
          key: domain.key,
          name: domain.name,
          features: domain.featureIds.length,
          handOversInside: inside.get(id) ?? 0,
        };
      }),
    };
  });
  return { frames, arrows: [...arrows.values()] };
}

/**
 * The second level: one member's top-level Feature domain as its Features,
 * and every hand-over that touches them. Null for a member or a key the map
 * does not hold.
 */
export function workspaceDomainLevel(
  model: WorkspaceMapModel,
  projectId: ProjectId,
  key: DomainKey,
): WorkspaceDomainLevel | null {
  const member = find(model, projectId);
  const domain = member?.domains.find((entry) => entry.key === key);
  if (!member || !domain) return null;
  const insideIds = new Set<string>(domain.featureIds);
  const isIn = (end: WorkspaceFeature) => end.projectId === projectId && insideIds.has(end.featureId);
  const nodeOf = (end: WorkspaceFeature) => (isIn(end) ? featureNodeId(projectId, end.featureId) : topBox(model, end));

  const joined = new Set<string>();
  const reached = new Set<string>();
  const arrows = new Map<string, WorkspaceDomainArrow>();
  for (const handOver of model.handOvers) {
    const [fromIn, toIn] = [isIn(handOver.from), isIn(handOver.to)];
    if (!fromIn && !toIn) continue;
    const [from, to] = [nodeOf(handOver.from), nodeOf(handOver.to)];
    if (from === null || to === null || from === to) continue;
    for (const [end, at, here] of [
      [handOver.from, from, fromIn],
      [handOver.to, to, toIn],
    ] as const) {
      if (here) joined.add(end.featureId);
      else reached.add(at);
    }
    const id = `${from}>${to}`;
    const arrow = arrows.get(id);
    if (arrow) arrow.handOvers.push(handOver);
    else {
      const acrossMembers = handOver.from.projectId !== handOver.to.projectId;
      arrows.set(id, { id, from, to, handOvers: [handOver], acrossMembers, crosses: !(fromIn && toIn) });
    }
  }

  const boxes = member.map.features
    .filter((feature) => insideIds.has(feature.featureId))
    .map((feature): WorkspaceFeatureBox => ({
      id: featureNodeId(projectId, feature.featureId),
      projectId,
      featureId: feature.featureId,
      name: feature.name,
    }));
  const others = model.drawn.flatMap((other) =>
    other.domains
      .filter((entry) => reached.has(domainNodeId(other.projectId, entry.key)))
      .map(
        (entry): WorkspaceEdgeBox => ({
          id: domainNodeId(other.projectId, entry.key),
          projectId: other.projectId,
          key: entry.key,
          name: entry.name,
          memberName: other.name,
          otherMember: other !== member,
        }),
      ),
  );
  return {
    projectId,
    memberName: member.name,
    key: domain.key,
    name: domain.name,
    features: boxes.filter((box) => joined.has(box.featureId)),
    alone: boxes.filter((box) => !joined.has(box.featureId)),
    others,
    arrows: [...arrows.values()],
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
 * Where a URL's place lands on the map now. A Feature opens its top-level
 * Feature domain; a member, a Feature domain or a Feature the map does not
 * hold opens the first level, which says what it could not find.
 */
export function workspaceMapStop(model: WorkspaceMapModel, place: WorkspaceMapPlace): WorkspaceMapStop {
  const { member: projectId, domain: key, feature: featureId } = place;
  if (projectId === null) return { level: "workspace", missing: null };
  const member = find(model, projectId);
  if (!member) {
    const named = model.members.find((entry) => entry.projectId === projectId);
    return {
      level: "workspace",
      missing: named
        ? `${named.name} is not on this map: ${named.note ?? "its Feature map cannot be read."}`
        : "That project is not a member of this Workspace.",
    };
  }
  if (featureId !== null) {
    const selection = workspaceSelection(model, projectId, featureId);
    const top = selection ? member.topOf.get(selection.feature.featureId) : undefined;
    const domain = top === undefined ? null : workspaceDomainLevel(model, projectId, top);
    if (selection && domain) return { level: "domain", domain, selection };
    return { level: "workspace", missing: `${member.name}'s Feature map does not hold that Feature now.` };
  }
  if (key === null) return { level: "workspace", missing: null };
  const domain = workspaceDomainLevel(model, projectId, key);
  return domain
    ? { level: "domain", domain, selection: null }
    : { level: "workspace", missing: `${member.name}'s Feature map has no such top-level Feature domain now.` };
}
