/**
 * A **Workspace**'s Feature map: every member's Features on one map, joined
 * two ways. A **Hand-over** is drawn from one Feature to the other, inside
 * one member or across two, as the members' maps store it. An **API call**
 * between two members is drawn from the Feature whose Map evidence cites the
 * calling file to the Feature whose evidence cites the route's file: read
 * off the code, so two members are joined even before anyone writes a
 * hand-over between them. Each member is a frame of its Features that a
 * line joins; the rest are one "+N" box in its frame, so every Feature is
 * somewhere on it. Selecting a Feature lights the whole path through it,
 * across members, and says where its user goes on to and comes from and
 * what it calls. Each **External** of the Workspace is a box of its own,
 * outside every member's frame, drawn whether or not anything reaches it.
 * Each **Connection** is an arrow of its own, from a Feature or an External
 * to another, labelled with its verb; a path lit through a Feature or an
 * External follows Connections as it follows hand-overs and calls, so a
 * Feature that publishes to a workflow which triggers another member's
 * Feature reads as one path. A request an approved, Fresh `calls`
 * Connection demonstrably cites is drawn as that Connection rather than as
 * a dotted arrow beside it, unless the raw arrows are asked for
 * (`call-folds.ts`): the call itself is kept whole in the model.
 *
 * Derived from the members' own maps on every ask and stored nowhere: each
 * member keeps its own `feature-map.json`, and a change to the map is made
 * there; the Externals and Connections are read from the Workspace's
 * `workspace-map.json`. A Connection whose end the map does not hold now is
 * a named gap, never an arrow to nothing.
 * A member is on the map only by its **Project id**, the name a
 * hand-over gives another project; a member with none, or whose map cannot be
 * read, is a named gap. Free of Node imports and asks no **Agent**.
 */

import { AMBIGUOUS_MEMBER, namedMember, projectOwner } from "./member-ownership";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { appLayer, NO_DOMAIN, type DomainKey } from "@/lib/wiki/feature-map/layers";
import { domainPath, findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import { pathThroughBox } from "@/lib/wiki/feature-map/overview";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import type { Feature, FeatureDomain, FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { ApiCallCertainty, ApiCallEvidence } from "./api-calls";
import { foldedCounts, unfolded, type CallFold } from "./call-folds";
import type { ConnectionVerdict, ConnectionVerdicts } from "./connection-drift-model";
import type { WorkspaceMapPlace } from "./workspace-url";
import type { Connection, ConnectionEnd, External, ExternalKind } from "./workspace-map-file";

/** A member as the map reads it: its map, or why it has none to draw. */
export type MapMember = {
  identity: string;
  /** Set only if this member's Project id resolves to this physical checkout. */
  checkout?: string | null;
  name: string;
  projectId: ProjectId | null;
  map: FeatureMap | null;
  /** Why it has no Features on the map, in the reader's words; null when it has. */
  note: string | null;
  /** Its source root, where a Connection's evidence in its code is captured; null when it cannot be read. */
  cwd?: string | null;
  /** Its wiki dir beside `cwd`, which places a capture's commit when the evidence is checked for Drift. */
  wikiDir?: string | null;
  /** The revision `map` was read at, which a write to that map is built on; null when there is none. */
  revision?: FeatureMapRevision | null;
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

/** The API calls from one member to another, as `api-calls.ts` reads them, by member identity. */
export type MemberCalls = { from: string; to: string; evidence: readonly ApiCallEvidence[] };

/** The requests from one Feature's files that another Feature's routes serve. */
export type WorkspaceCall = {
  from: WorkspaceFeature;
  to: WorkspaceFeature;
  /** In the calling member's file order; never empty. */
  evidence: ApiCallEvidence[];
  /** Certain when any one request is certain. */
  certainty: ApiCallCertainty;
};

/** A request between two members that the map cannot put on a Feature, and why. */
export type CallGap = { fromMember: string; toMember: string; evidence: ApiCallEvidence; reason: string };

/** One end of a Connection as the map finds it now: a Feature on it, an External, or a gap that says why it is neither. */
export type ConnectionEndView =
  | { kind: "feature"; feature: WorkspaceFeature }
  | { kind: "external"; key: string; name: string; externalKind: ExternalKind }
  /** `label` is what the file names: the Feature by its id, or the External by its key. */
  | { kind: "gap"; end: ConnectionEnd; label: string; reason: string };

/**
 * A Connection with both its ends as the map finds them. It is drawn only
 * when neither end is a gap. `verdict` is its evidence judged against the
 * members' checkouts for this request; absent when it was not judged.
 */
export type WorkspaceConnection = {
  connection: Connection;
  from: ConnectionEndView;
  to: ConnectionEndView;
  verdict?: ConnectionVerdict;
};

export const frameNodeId = (identity: string) => `frame:${identity}`;
export const noteNodeId = (identity: string) => `note:${identity}`;
export const aloneNodeId = (identity: string) => `alone:${identity}`;
export const featureNodeId = (projectId: string, featureId: string) => `feature:${projectId}/${featureId}`;
export const externalNodeId = (key: string) => `external:${key}`;
/** The anchor an External's box leads to: its entry under the map, where it is edited. */
export const externalAnchor = (index: number) => `workspace-external-${index}`;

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
  /** Its Features that a drawn line joins, in its map's order. */
  features: WorkspaceFeatureBox[];
  /** Its Features no line joins, in its map's order: one "+N" box. */
  alone: WorkspaceFeatureBox[];
};

/**
 * One line between two boxes: a hand-over or the API calls from one Feature
 * to another, or a Connection, from a Feature or an External to another.
 */
export type WorkspaceArrow = { id: string; from: string; to: string; acrossMembers: boolean } & (
  | { kind: "hand-over"; handOver: WorkspaceHandOver }
  | { kind: "call"; call: WorkspaceCall }
  /** `folded`: how many API call requests it is drawn for, when any (`call-folds.ts`). */
  | { kind: "connection"; connection: WorkspaceConnection; folded?: number }
);

/** An External's box, outside every member's frame. */
export type WorkspaceExternalBox = {
  id: string;
  key: string;
  kind: ExternalKind;
  name: string;
  note: string;
  /** Written by an Agent and not approved yet. */
  unverified: boolean;
};

export type WorkspaceOverview = {
  frames: WorkspaceFrame[];
  /** In the order the Workspace's `workspace-map.json` holds them. */
  externals: WorkspaceExternalBox[];
  arrows: WorkspaceArrow[];
};

/** One end of a selected Feature's hand-over: a Feature on the map, or a gap that says why it is not. */
export type SelectedEnd =
  | { kind: "feature"; feature: WorkspaceFeature; unverified: boolean }
  | { kind: "gap"; featureId: FeatureId; reason: string; unverified: boolean };

export type WorkspaceSelection = {
  projectId: ProjectId;
  /**
   * The member drawn for `projectId`, by its registry identity: the one
   * checkout this Feature was read from. Two checkouts may share a Project id,
   * so the id alone does not name it (COD-303).
   */
  memberIdentity: string;
  memberName: string;
  feature: Feature;
  /** The Feature domains around it in its own map, outermost first. */
  domains: FeatureDomain[];
  goesTo: SelectedEnd[];
  reachedFrom: WorkspaceFeature[];
  /** The calls its files make that another member's Features serve. */
  calls: WorkspaceCall[];
  /** The calls of another member's Features that its routes serve. */
  calledBy: WorkspaceCall[];
  /** The Connections it makes, to an External or another member's Feature. */
  connectionsOut: WorkspaceConnection[];
  /** The Connections that reach it. */
  connectionsIn: WorkspaceConnection[];
};

/** A selected External: what it is, and the Connections from and to it. */
export type WorkspaceExternalSelection = {
  external: External;
  /** Its place in the Workspace's list, which names its entry under the map. */
  index: number;
  connectionsOut: WorkspaceConnection[];
  connectionsIn: WorkspaceConnection[];
};

/**
 * A selected Connection (COD-303): the Connection as the map reads it now,
 * with its ends and its evidence's verdict, and the boxes and arrow it lights.
 */
export type WorkspaceConnectionSelection = {
  connection: WorkspaceConnection;
  /** Its arrow and the boxes at its two ends; empty sets for one the map cannot draw. */
  lit: { boxes: Set<string>; arrows: Set<string> };
};

/** The place a URL names, as the map holds it now: a Feature, an External or a Connection selected, or none. */
export type WorkspaceMapStop = {
  selection: WorkspaceSelection | null;
  externalSelection?: WorkspaceExternalSelection | null;
  connectionSelection?: WorkspaceConnectionSelection | null;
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

/** The Workspace's members and every line between their Features, read once per request. */
export type WorkspaceMapModel = {
  members: MapMember[];
  /** The members on the map, in the Workspace's order. */
  drawn: Drawn[];
  handOvers: WorkspaceHandOver[];
  gaps: HandOverGap[];
  calls: WorkspaceCall[];
  callGaps: CallGap[];
  /** The Workspace's Externals, in its file's order. */
  externals: External[];
  /** Every Connection of the Workspace, in its file's order, drawn or a gap. */
  connections: WorkspaceConnection[];
};

/** What crosses members, from the Workspace's `workspace-map.json`, with each Connection's evidence judged. */
export type Crossing = {
  externals?: readonly External[];
  connections?: readonly Connection[];
  verdicts?: Partial<ConnectionVerdicts>;
};

function featureOf(member: Drawn, feature: Feature): WorkspaceFeature {
  return { projectId: member.projectId, featureId: feature.featureId, name: feature.name, memberName: member.name };
}

/**
 * The map's members and hand-overs. A member whose Project id another member
 * already has is a gap: two checkouts of one project cannot both answer a
 * hand-over to it.
 */
export function workspaceMapModel(
  members: readonly MapMember[],
  memberCalls: readonly MemberCalls[] = [],
  crossing: Crossing = {},
): WorkspaceMapModel {
  const drawn: Drawn[] = [];
  const byProject = new Map<string, Drawn>();
  const noted = members.map((member): MapMember => {
    if (member.projectId === null) return member;
    const owner = projectOwner(members, member.projectId);
    if (!owner) return { ...member, note: AMBIGUOUS_MEMBER };
    if (owner !== member) return { ...member, note: `${owner.name} serves the same Project id. Its checkout is used on this map.` };
    if (member.note !== null || member.map === null) return member;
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
          const named = namedMember(noted, projectId);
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
  const { calls, callGaps } = placeCalls(noted, drawn, memberCalls);
  const externals = [...(crossing.externals ?? [])];
  const connections = (crossing.connections ?? []).map(
    (connection): WorkspaceConnection => {
      const verdict = crossing.verdicts?.[connection.connectionId];
      return {
        connection,
        from: endView(connection.from, byProject, noted, externals),
        to: endView(connection.to, byProject, noted, externals),
        ...(verdict && { verdict }),
      };
    },
  );
  return { members: noted, drawn, handOvers, gaps, calls, callGaps, externals, connections };
}

/**
 * One end of a Connection as the map finds it now. A Feature its member's
 * map no longer holds, and a member that is not on the map (not registered
 * here, no Project id, a map that cannot be read), are gaps that say so.
 */
function endView(
  end: ConnectionEnd,
  byProject: ReadonlyMap<string, Drawn>,
  members: readonly MapMember[],
  externals: readonly External[],
): ConnectionEndView {
  if (end.kind === "external") {
    const external = externals.find((each) => each.key === end.key);
    return external
      ? { kind: "external", key: external.key, name: external.name, externalKind: external.kind }
      : { kind: "gap", end, label: `External ${end.key}`, reason: "No External has that key in this Workspace now." };
  }
  const label = `Feature ${end.featureId}`;
  const member = byProject.get(end.projectId);
  if (!member) {
    const named = namedMember(members, end.projectId);
    const reason = named
      ? `${named.name} is not on this map: ${named.note ?? "its Feature map cannot be read."}`
      : "No member of this Workspace has its Project id on this machine: its member may not be registered here.";
    return { kind: "gap", end, label, reason };
  }
  const feature = findFeature(member.map, end.featureId);
  if (feature) return { kind: "feature", feature: featureOf(member, feature) };
  const retired = findRetiredFeature(member.map, end.featureId);
  return retired
    ? { kind: "gap", end, label: retired.retired.name, reason: `${member.name}'s Feature map retired it.` }
    : { kind: "gap", end, label, reason: `${member.name}'s Feature map does not hold it now.` };
}

/** Whether neither end of `connection` is a gap, so the map draws it as an arrow. */
export const isDrawn = (connection: WorkspaceConnection): boolean =>
  connection.from.kind !== "gap" && connection.to.kind !== "gap";

/** The box an end is drawn as, or null for a gap. */
function endNodeId(end: ConnectionEndView): string | null {
  if (end.kind === "feature") return featureNodeId(end.feature.projectId, end.feature.featureId);
  return end.kind === "external" ? externalNodeId(end.key) : null;
}

/** Whether `end` is the Feature of `projectId` with `featureId`. */
const isFeatureEnd = (end: ConnectionEndView, projectId: string, featureId: string) =>
  end.kind === "feature" && end.feature.projectId === projectId && end.feature.featureId === featureId;

/** Whether `end` is the External `key`. */
const isExternalEnd = (end: ConnectionEndView, key: string) => end.kind === "external" && end.key === key;

/**
 * Every box and arrow on a path through the box `start`. Every line is read
 * the way things move along it: a Connection that consumes from a queue or a
 * workflow is followed from that end to the Feature that consumes, so one
 * Feature that publishes to a queue and another that consumes from it are
 * on one path, whichever way each arrow is drawn.
 */
export function workspacePath(arrows: readonly WorkspaceArrow[], start: string): { boxes: Set<string>; arrows: Set<string> } {
  return pathThroughBox(
    arrows.map((arrow) =>
      arrow.kind === "connection" && arrow.connection.connection.verb === "consumes-from"
        ? { id: arrow.id, from: arrow.to, to: arrow.from }
        : arrow,
    ),
    start,
  );
}

/** A path as Map evidence and the HTTP reader both name it: relative to the checkout, `/` separated. */
const posix = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "");

/** By file, the Features whose Map evidence cites it, in the map's order. */
function citedBy(member: Drawn): Map<string, Feature[]> {
  const index = new Map<string, Feature[]>();
  for (const feature of member.map.features) {
    for (const path of new Set(feature.evidence.map((entry) => posix(entry.reference.path)))) {
      const list = index.get(path);
      if (list) list.push(feature);
      else index.set(path, [feature]);
    }
  }
  return index;
}

/**
 * Each request between two members on the Features at its two ends: every
 * Feature whose evidence cites the calling file, to every Feature whose
 * evidence cites the route's file. A request no Feature at one end cites is
 * a gap, never guessed onto a Feature; a member that is not on the map draws
 * none of its calls, as it draws none of its Features.
 */
function placeCalls(members: readonly MapMember[], drawn: readonly Drawn[], memberCalls: readonly MemberCalls[]) {
  const byMember = new Map(members.map((member) => [member.identity, member]));
  const byIdentity = new Map(drawn.map((member) => [member.identity, { member, cited: citedBy(member) }]));
  const pairs = new Map<string, WorkspaceCall>();
  const callGaps: CallGap[] = [];
  for (const between of memberCalls) {
    const [from, to] = [byIdentity.get(between.from), byIdentity.get(between.to)];
    if (!from || !to) {
      const source = byMember.get(between.from);
      const target = byMember.get(between.to);
      if (!source || !target) continue;
      const missing = !from ? source : target;
      const reason = missing.note ?? `No Feature map is available for ${missing.name}.`;
      for (const evidence of between.evidence) {
        callGaps.push({ fromMember: source.name, toMember: target.name, evidence, reason });
      }
      continue;
    }
    for (const evidence of between.evidence) {
      const callers = from.cited.get(posix(evidence.call.file)) ?? [];
      const callees = to.cited.get(posix(evidence.route.file)) ?? [];
      if (callers.length === 0 || callees.length === 0) {
        const [member, file] = callers.length === 0 ? [from.member, evidence.call.file] : [to.member, evidence.route.file];
        callGaps.push({
          fromMember: from.member.name,
          toMember: to.member.name,
          evidence,
          reason: `No Feature of ${member.name} cites ${file} in its Map evidence.`,
        });
        continue;
      }
      for (const caller of callers) {
        for (const callee of callees) {
          const key = `${from.member.projectId}/${caller.featureId}>${to.member.projectId}/${callee.featureId}`;
          const call = pairs.get(key);
          if (call) {
            call.evidence.push(evidence);
            if (evidence.certainty === "certain") call.certainty = "certain";
          } else {
            pairs.set(key, {
              from: featureOf(from.member, caller),
              to: featureOf(to.member, callee),
              evidence: [evidence],
              certainty: evidence.certainty,
            });
          }
        }
      }
    }
  }
  return { calls: [...pairs.values()], callGaps };
}

function find(model: WorkspaceMapModel, projectId: string): Drawn | null {
  return model.drawn.find((member) => member.projectId === projectId) ?? null;
}

/**
 * Every member's frame of Features, every External's box, and every line the
 * map draws. A request `folds` covers is drawn as its Connection and left
 * out of its call's arrow, which is drawn for the rest, if any; a call
 * keeps its arrow's id, `call:<index>`, folded or not.
 */
export function workspaceOverview(
  model: WorkspaceMapModel,
  externals: readonly External[] = model.externals,
  folds: readonly CallFold[] = [],
): WorkspaceOverview {
  const counts = foldedCounts(folds);
  const drawnConnections = model.connections.filter(isDrawn);
  const joined = new Set([
    ...[...model.handOvers, ...model.calls].flatMap(({ from, to }) => [
      featureNodeId(from.projectId, from.featureId),
      featureNodeId(to.projectId, to.featureId),
    ]),
    ...drawnConnections.flatMap(({ from, to }) => [endNodeId(from), endNodeId(to)]).filter((id) => id !== null),
  ]);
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
    externals: externals.map(({ key, kind, name, note, unverified }) => ({
      id: externalNodeId(key),
      key,
      kind,
      name,
      note,
      unverified: unverified === true,
    })),
    arrows: [
      ...model.handOvers.map(
        (handOver, index): WorkspaceArrow => ({
          kind: "hand-over",
          id: `hand-over:${index}`,
          from: featureNodeId(handOver.from.projectId, handOver.from.featureId),
          to: featureNodeId(handOver.to.projectId, handOver.to.featureId),
          handOver,
          acrossMembers: handOver.from.projectId !== handOver.to.projectId,
        }),
      ),
      ...model.calls.flatMap((all, index): WorkspaceArrow[] => {
        const call = unfolded(all, folds.filter((fold) => fold.call === index));
        if (!call) return [];
        return [
          {
            kind: "call",
            id: `call:${index}`,
            from: featureNodeId(call.from.projectId, call.from.featureId),
            to: featureNodeId(call.to.projectId, call.to.featureId),
            call,
            acrossMembers: true,
          },
        ];
      }),
      ...drawnConnections.map(
        (connection): WorkspaceArrow => ({
          kind: "connection",
          id: `connection:${connection.connection.connectionId}`,
          from: endNodeId(connection.from)!,
          to: endNodeId(connection.to)!,
          connection,
          ...(counts.has(connection.connection.connectionId) && { folded: counts.get(connection.connection.connectionId)! }),
          acrossMembers:
            connection.from.kind !== "feature" ||
            connection.to.kind !== "feature" ||
            connection.from.feature.projectId !== connection.to.feature.projectId,
        }),
      ),
    ],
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
    memberIdentity: member.identity,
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
    calls: model.calls.filter((call) => isIt(call.from)),
    calledBy: model.calls.filter((call) => isIt(call.to)),
    connectionsOut: model.connections.filter(({ from }) => isFeatureEnd(from, projectId, feature.featureId)),
    connectionsIn: model.connections.filter(({ to }) => isFeatureEnd(to, projectId, feature.featureId)),
  };
}

/** An External of the Workspace, with the Connections from and to it. */
export function workspaceExternalSelection(model: WorkspaceMapModel, key: string): WorkspaceExternalSelection | null {
  const index = model.externals.findIndex((external) => external.key === key);
  if (index < 0) return null;
  return {
    external: model.externals[index]!,
    index,
    connectionsOut: model.connections.filter(({ from }) => isExternalEnd(from, key)),
    connectionsIn: model.connections.filter(({ to }) => isExternalEnd(to, key)),
  };
}

/**
 * Where a URL's place lands on the map now: the Feature it selects, or none
 * with what it could not find, for a member or a Feature the map does not
 * hold.
 */
export function workspaceMapStop(model: WorkspaceMapModel, place: WorkspaceMapPlace): WorkspaceMapStop {
  const { member: projectId, feature: featureId } = place;
  const key = place.external ?? null;
  const connectionId = place.connection ?? null;
  if (key === null && connectionId !== null) {
    const connection = model.connections.find((entry) => entry.connection.connectionId === connectionId);
    if (!connection) {
      return { selection: null, connectionSelection: null, missing: "This Workspace has no Connection with that id now." };
    }
    const drawn = isDrawn(connection);
    const ends = drawn ? [endNodeId(connection.from)!, endNodeId(connection.to)!] : [];
    return {
      selection: null,
      connectionSelection: {
        connection,
        lit: { boxes: new Set(ends), arrows: new Set(drawn ? [`connection:${connectionId}`] : []) },
      },
      missing: null,
    };
  }
  if (key !== null) {
    const externalSelection = workspaceExternalSelection(model, key);
    return externalSelection
      ? { selection: null, externalSelection, missing: null }
      : { selection: null, externalSelection: null, missing: "This Workspace has no External with that key now." };
  }
  if (projectId === null || featureId === null) return { selection: null, missing: null };
  const member = find(model, projectId);
  if (!member) {
    const named = namedMember(model.members, projectId);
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
