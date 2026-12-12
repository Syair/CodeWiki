/**
 * A **Workspace** as a diagram of its members: each member a box, and the
 * two kinds of evidence that relate two members as arrows between them.
 *
 * - A *hand-over* arrow stands for every **Hand-over** from Features of one
 *   member to Features of another, read from the Workspaces'
 *   `workspace-map.json` and from what the handing-over member's own
 *   **Feature map** still holds (`cross-member-hand-overs.ts`); it is labelled with the first Feature it leads to and
 *   "+N", and says when a hand-over on it was written unverified.
 * - A *package* arrow is a **package dependency** (`package-dependencies.ts`),
 *   labelled with the package name.
 * - An *API* arrow is an **API call** (`api-calls.ts`): the requests of one
 *   member that another member's routes serve, labelled with the first route
 *   it reaches and "+N", and a guess unless one request matched for certain.
 *
 * The Workspace's **External**s are counted, not drawn: they are boxes of the
 * Workspace Feature map, and the diagram says how many there are.
 *
 * Everything is read off the members on every request, laid out on the
 * server with the same layout code as the Feature map's flow, and stored
 * nowhere. A member that cannot be read is still a box, a named gap with no
 * arrow; one with no wiki is a box with no Features that its code
 * dependencies still join. No **Agent** is asked anything. App only.
 */

import { layoutFlow, type FlowLayout } from "@/lib/util/flow-layout";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { featureMapUrl, featureUrl } from "@/lib/wiki/placement/reader-url";
import { arrowLabel, FLOW_TYPE, wrappedLines } from "@/lib/wiki/reader/feature-map-flow";
import { accessMember, hasRegisteredPair, memberName } from "./members";
import { readApiCalls, type ApiCallCertainty, type ApiCallEvidence } from "./api-calls";
import type { DeclaredDependency } from "./npm-manifests";
import { readPackageDependencies } from "./package-dependencies";
import { routeName, unsure } from "./system-arrows";
import { distinctHandOvers, withStoredHandOvers } from "./cross-member-hand-overs";
import type { CrossMemberHandOver } from "./workspace-map-file";
import { readWorkspaceMapState } from "./workspace-map-store";

/** One member's box. */
export type SystemMember = {
  identity: string;
  name: string;
  /** Features its map holds; null when it has no map that can be read. */
  features: number | null;
  /** Its own Feature map's URL; null when its wiki has no Project id or cannot be read. */
  mapUrl: string | null;
  /** Why the box leads nowhere or is drawn without arrows, in the reader's words; null when it does not. */
  note: string | null;
  /** True for a member that cannot be read at all: it is drawn, with no arrow. */
  gap: boolean;
};

/** A Feature at one end of a hand-over between members, with the URL of its own reader when there is one. */
export type SystemFeature = { name: string; url: string | null };

export type SystemHandOver = { from: SystemFeature; to: SystemFeature; unverified: boolean };

export type SystemArrow =
  | { kind: "hand-over"; id: string; from: string; to: string; handOvers: SystemHandOver[] }
  | { kind: "package"; id: string; from: string; to: string; evidence: DeclaredDependency[] }
  | { kind: "api"; id: string; from: string; to: string; evidence: ApiCallEvidence[]; certainty: ApiCallCertainty };

/** How many Externals the Workspace holds, or why that cannot be said. */
export type SystemExternals = { count: number; problem: null } | { count: null; problem: string };

export type SystemDiagram = {
  members: SystemMember[];
  externals: SystemExternals;
  /** Hand-overs, then package dependencies, then API calls, each by caller then callee in the workspace's order. */
  arrows: SystemArrow[];
  layout: FlowLayout;
  /** Each arrow's label, by id. */
  labels: Record<string, string>;
};

type Reading = {
  member: SystemMember;
  projectId: ProjectId | null;
  map: FeatureMap | null;
};

async function readMember(resolved: ResolvedMember): Promise<Reading> {
  const name = memberName(resolved);
  const access = await accessMember(resolved);
  if (!access.ok) {
    const unreadable = access.gap.kind !== "wiki-missing";
    return {
      member: { identity: resolved.identity, name, features: null, mapUrl: null, note: access.gap.message, gap: unreadable },
      projectId: null,
      map: null,
    };
  }
  const [id, loaded] = await Promise.all([readWikiProjectId(access.target.wikiDir), readFeatureMap(access.target.wikiDir)]);
  const projectId = id.kind === "valid" ? id.id : null;
  const map = loaded.load.status === "ok" ? loaded.load.map : null;
  const note =
    projectId === null
      ? "Its wiki has no Project id, so its Feature map cannot be opened from here."
      : map === null
        ? "Its Feature map cannot be read."
        : null;
  return {
    member: {
      identity: resolved.identity,
      name,
      features: map ? map.features.length : null,
      mapUrl: projectId ? featureMapUrl(projectId) : null,
      note,
      gap: false,
    },
    projectId,
    map,
  };
}

function feature(projectId: ProjectId | null, map: FeatureMap | null, featureId: FeatureId, fallback: string): SystemFeature {
  const found = map ? findFeature(map, featureId) : null;
  if (!found) return { name: fallback, url: null };
  return { name: found.name, url: projectId ? featureUrl(projectId, found) : null };
}

/** The hand-overs from one member's Features to another member's, bundled per pair of members. */
function handOverArrows(readings: readonly Reading[]): SystemArrow[] {
  const byProject = new Map<string, Reading>();
  for (const reading of readings) if (reading.projectId) byProject.set(reading.projectId, reading);
  const arrows = new Map<string, Extract<SystemArrow, { kind: "hand-over" }>>();
  for (const from of readings) {
    if (!from.map) continue;
    for (const source of from.map.features) {
      for (const entry of source.handsOverTo) {
        if (!("projectId" in entry)) continue;
        const to = byProject.get(entry.projectId);
        if (!to || to === from) continue;
        const id = `hand-over:${from.member.identity}>${to.member.identity}`;
        const handOver: SystemHandOver = {
          from: { name: source.name, url: from.projectId ? featureUrl(from.projectId, source) : null },
          to: feature(to.projectId, to.map, entry.featureId, `Feature ${entry.featureId}`),
          unverified: entry.unverified === true,
        };
        const arrow = arrows.get(id);
        if (arrow) arrow.handOvers.push(handOver);
        else arrows.set(id, { kind: "hand-over", id, from: from.member.identity, to: to.member.identity, handOvers: [handOver] });
      }
    }
  }
  return [...arrows.values()];
}

/** The label of an arrow: the first thing it names and how many more it carries. */
export function systemLabel(arrow: SystemArrow): string {
  if (arrow.kind === "hand-over") return arrowLabel(arrow.handOvers[0]!.to.name, arrow.handOvers.length - 1);
  if (arrow.kind === "api") {
    const routes = [...new Set(arrow.evidence.map(({ route }) => routeName(route)))];
    return arrowLabel(routes[0]!, routes.length - 1);
  }
  const names = [...new Set(arrow.evidence.map((entry) => entry.packageName))];
  return arrowLabel(names[0]!, names.length - 1);
}

const UNVERIFIED_MARK = 16;

export const MEMBER_BOX = { width: 208, nameChars: 26, nameLine: 20, padding: 12, countLine: 18 } as const;

/**
 * The Workspace's members and how they relate, laid out, and how many
 * Externals it holds at `location`, its save location (null for one not yet
 * moved over). Never throws for one member's fault, nor for the file's.
 */
export async function readSystemDiagram(
  members: readonly ResolvedMember[],
  location: string | null,
  /** The cross-member Hand-overs other Workspaces store, which this one reads between its own members too. */
  elsewhere: readonly CrossMemberHandOver[] = [],
): Promise<SystemDiagram> {
  // Only the arrows are used here. The cards, gaps and stored assertions
  // still need the same reads even with a single registered checkout.
  const pair = hasRegisteredPair(members);
  const [own, packages, api, held] = await Promise.all([
    Promise.all(members.map(readMember)),
    pair ? readPackageDependencies(members) : { dependencies: [] },
    pair ? readApiCalls(members) : { calls: [] },
    readWorkspaceMapState(location),
  ]);
  const stored = distinctHandOvers([...(held.status === "ok" ? held.handOvers : []), ...elsewhere]);
  const readings = own.map((reading) =>
    reading.map ? { ...reading, map: withStoredHandOvers(reading.map, reading.projectId, stored) } : reading,
  );
  const externals: SystemExternals =
    held.status === "ok"
      ? { count: held.externals.length, problem: null }
      : held.status === "no-location"
        ? { count: 0, problem: null }
        : { count: null, problem: held.message };
  const unreadable = new Set(readings.filter((reading) => reading.member.gap).map((reading) => reading.member.identity));
  const arrows: SystemArrow[] = [
    ...handOverArrows(readings),
    ...packages.dependencies
      .filter((dependency) => !unreadable.has(dependency.from) && !unreadable.has(dependency.to))
      .map(
        (dependency): SystemArrow => ({
          kind: "package",
          id: `package:${dependency.from}>${dependency.to}`,
          from: dependency.from,
          to: dependency.to,
          evidence: dependency.evidence,
        }),
      ),
    ...api.calls
      .filter((call) => !unreadable.has(call.from) && !unreadable.has(call.to))
      .map(
        (call): SystemArrow => ({
          kind: "api",
          id: `api:${call.from}>${call.to}`,
          from: call.from,
          to: call.to,
          evidence: call.evidence,
          certainty: call.certainty,
        }),
      ),
  ];
  const labels = Object.fromEntries(arrows.map((arrow) => [arrow.id, systemLabel(arrow)]));
  const { label } = FLOW_TYPE;
  const layout = await layoutFlow({
    boxes: readings.map(({ member }) => ({
      id: member.identity,
      width: MEMBER_BOX.width,
      height: MEMBER_BOX.padding * 2 + wrappedLines(member.name, MEMBER_BOX.nameChars) * MEMBER_BOX.nameLine + MEMBER_BOX.countLine,
    })),
    arrows: arrows.map((arrow) => ({
      id: arrow.id,
      from: arrow.from,
      to: arrow.to,
      label: {
        text: labels[arrow.id]!,
        // An arrow that is not sure carries a mark before its words.
        width:
          Math.ceil(labels[arrow.id]!.length * label.charWidth + label.padding) +
          (unsure(arrow) ? UNVERIFIED_MARK : 0),
        height: label.height,
      },
    })),
  });
  return { members: readings.map(({ member }) => member), externals, arrows, layout, labels };
}
