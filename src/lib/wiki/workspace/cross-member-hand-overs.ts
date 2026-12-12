/**
 * Cross-member **Hand-over**s as every reader sees them: one set, whichever
 * of the two places holds each (COD-291).
 *
 * A Hand-over from a Feature of one **Workspace** member to a Feature of
 * another is stored in the Workspace's `workspace-map.json`. A member map
 * written before that rule may still hold one on the handing-over Feature's
 * `handsOverTo`, until a move takes it out (`hand-over-move.ts`). A reader
 * lays the Workspace's entries over the member's map
 * ({@link withStoredHandOvers}), so "Hands over to", "Reached from", the
 * Workspace Feature map and the system diagram read one map in which a
 * Hand-over is where it always was, before a move and after it.
 *
 * A move writes the Workspace's file first and removes from the member's map
 * second, so a move stopped between the two leaves the Hand-over in both
 * places and never in neither. The overlay reads such a pair as one
 * Hand-over, with the Workspace's copy and its mark.
 *
 * Free of Node imports: it reads nothing, and is handed what was read.
 */

import { findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import type { FeatureMap, HandOver } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { projectOwner } from "./member-ownership";
import type { MapMember } from "./workspace-map";
import { handOverKey, type CrossMemberHandOver, type HandOverEnd } from "./workspace-map-file";

/** One end of a cross-member Hand-over as a reader names it: the Feature's and its member's names, null where they cannot be read. */
export type NamedHandOverEnd = HandOverEnd & { name: string | null; memberName: string | null };

/** `end` with the names `members` give it now. */
export function nameEnd(members: readonly MapMember[], end: HandOverEnd): NamedHandOverEnd {
  const member = projectOwner(members, end.projectId);
  const feature = member?.map ? findFeature(member.map, end.featureId) : null;
  return { ...end, name: feature?.name ?? null, memberName: member?.name ?? null };
}

/** `entries` with each Hand-over once, the first copy kept: two stores may each hold one while a move is under way. */
export function distinctHandOvers(entries: readonly CrossMemberHandOver[]): CrossMemberHandOver[] {
  const seen = new Map<string, CrossMemberHandOver>();
  for (const entry of entries) if (!seen.has(handOverKey(entry))) seen.set(handOverKey(entry), entry);
  return [...seen.values()];
}

/**
 * `map`, the map of the member whose Project id is `projectId`, with every
 * Hand-over of `stored` from one of its Features put on that Feature's
 * `handsOverTo`, after what the map holds itself. One the map also holds
 * (a move stopped half way) is read once, as the Workspace stores it. One
 * from a Feature the map does not hold is not put anywhere: the Workspace
 * view lists it. Nothing is written; `map` is not changed.
 */
export function withStoredHandOvers(
  map: FeatureMap,
  projectId: ProjectId | null,
  stored: readonly CrossMemberHandOver[],
): FeatureMap {
  if (projectId === null) return map;
  const from = new Map<string, CrossMemberHandOver[]>();
  for (const entry of stored) {
    if (entry.from.projectId !== projectId) continue;
    const list = from.get(entry.from.featureId) ?? [];
    list.push(entry);
    from.set(entry.from.featureId, list);
  }
  if (from.size === 0) return map;
  return {
    ...map,
    features: map.features.map((feature) => {
      const entries = from.get(feature.featureId);
      if (!entries) return feature;
      const handsOverTo: HandOver[] = [...feature.handsOverTo];
      for (const entry of entries) {
        const copy: HandOver = { projectId: entry.to.projectId, featureId: entry.to.featureId, ...(entry.unverified ? { unverified: true as const } : {}) };
        const held = handsOverTo.findIndex(
          (other) => "projectId" in other && other.projectId === entry.to.projectId && other.featureId === entry.to.featureId,
        );
        if (held >= 0) handsOverTo[held] = copy;
        else handsOverTo.push(copy);
      }
      return { ...feature, handsOverTo };
    }),
  };
}

/** The cross-member Hand-overs a member's own map still holds, as the Workspace would store them. */
export function handOversInMemberMap(map: FeatureMap, projectId: ProjectId): CrossMemberHandOver[] {
  return map.features.flatMap((feature) =>
    feature.handsOverTo.flatMap((entry): CrossMemberHandOver[] =>
      "projectId" in entry
        ? [
            {
              from: { projectId, featureId: feature.featureId },
              to: { projectId: entry.projectId, featureId: entry.featureId },
              ...(entry.unverified ? { unverified: true as const } : {}),
            },
          ]
        : [],
    ),
  );
}

function endProblem(end: HandOverEnd, members: readonly MapMember[], side: "from" | "to"): string | null {
  const member = members.find((each) => each.projectId === end.projectId);
  if (!member) return `No member of this Workspace has the Project id ${end.projectId} on this machine now.`;
  if (!member.map) return `${member.name}'s Feature map cannot be read, so its Feature ${end.featureId} cannot be checked: ${member.note ?? ""}`.trim();
  if (findFeature(member.map, end.featureId)) return null;
  const retired = findRetiredFeature(member.map, end.featureId);
  if (retired) {
    return side === "to"
      ? `${member.name}'s Feature map retired the Feature ${retired.retired.name}; name the Feature that took its place.`
      : `${member.name}'s Feature map retired the Feature ${retired.retired.name}, which this Hand-over leaves from.`;
  }
  return `${member.name}'s Feature map does not hold the Feature ${end.featureId} now.`;
}

/**
 * What keeps a cross-member Hand-over from being checked against `members`,
 * the Workspace's members as their maps read now: each end a live Feature of
 * a member, and the two members different. Empty when it holds.
 */
export function handOverProblems(ends: { from: HandOverEnd; to: HandOverEnd }, members: readonly MapMember[]): string[] {
  if (ends.from.projectId === ends.to.projectId) {
    return ["Both ends are Features of one member; that Hand-over is stored in the member's own Feature map."];
  }
  return [endProblem(ends.from, members, "from"), endProblem(ends.to, members, "to")].filter(
    (problem): problem is string => problem !== null,
  );
}
