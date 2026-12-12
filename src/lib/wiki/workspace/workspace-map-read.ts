/**
 * The **Workspace**'s Feature map as one request reads it: each member's own
 * map and the **API call**s between the members, read off their checkouts
 * now, and the Workspace's **External**s and **Connection**s from its save
 * location, each Connection's evidence checked for **Drift** against the
 * checkouts it cites (`connection-drift.ts`), laid out with the Feature map's
 * layout code (`workspace-map.ts` says what it draws). The cross-member
 * **Hand-over**s the Workspace stores, and those other Workspaces store, are
 * laid over the members' maps (`cross-member-hand-overs.ts`), so a Hand-over
 * is drawn the same whether a member's map or a Workspace holds it.
 * A request an approved, Fresh `calls` Connection demonstrably cites is
 * drawn as that Connection by default (`call-folds.ts`, sited by
 * `call-coverage.ts`), and the map without that fold is laid out beside it
 * for the reader who asks for the raw arrows.
 * Stored nowhere and asks no **Agent**. App only, as everything that reads
 * the registry.
 */

import { layoutGroupedFlow } from "@/lib/util/flow-layout";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { FLOW_TYPE, wrappedLines, type LaidOut } from "@/lib/wiki/reader/feature-map-flow";
import type { WorkspaceMapPlace } from "./workspace-url";
import { readApiCalls } from "./api-calls";
import { JudgedFiles, readCallSites } from "./call-coverage";
import { readHttpSurface } from "./http-routes";
import { callTotals, foldCalls, type CallFold, type CallTotals } from "./call-folds";
import { judgeConnections } from "./connection-drift";
import { distinctHandOvers, nameEnd, withStoredHandOvers, type NamedHandOverEnd } from "./cross-member-hand-overs";
import { memberFeatureUrl, readMapMembers } from "./map-members";
import { hasRegisteredPair } from "./members";
import { CONNECTION_VERB_WORDS, type CrossMemberHandOver } from "./workspace-map-file";
import { readWorkspaceMapState, type WorkspaceMapState } from "./workspace-map-store";
import {
  aloneNodeId,
  frameNodeId,
  noteNodeId,
  workspaceMapModel,
  workspaceMapStop,
  workspaceOverview,
  type CallGap,
  type HandOverGap,
  type WorkspaceConnection,
  type WorkspaceConnectionSelection,
  type WorkspaceExternalSelection,
  type WorkspaceOverview,
  type WorkspaceSelection,
} from "./workspace-map";

export type WorkspaceMapView = {
  /** The map as it is drawn by default: the requests `folds` cover drawn as their Connections. */
  laid: LaidOut<WorkspaceOverview>;
  /** The map with every API call its own arrow; null when nothing folds, so `laid` is that map. */
  rawLaid: LaidOut<WorkspaceOverview> | null;
  /** The requests drawn as a Connection rather than an arrow of their own, by call and Connection. */
  folds: CallFold[];
  callTotals: CallTotals;
  truncatedMembers: string[];
  selection: WorkspaceSelection | null;
  /** Null when the highlighted Feature has no verifiable reader link. */
  selectionUrl: string | null;
  /** The External selected, when the place names one instead of a Feature. */
  externalSelection: WorkspaceExternalSelection | null;
  /** The Connection selected, when the place names one (COD-303). */
  connectionSelection: WorkspaceConnectionSelection | null;
  /** What the URL named that the map does not hold now; null when it named nothing more. */
  missing: string | null;
  /** Hand-overs the map holds no target for, so it does not draw them. */
  gaps: HandOverGap[];
  /** Requests between two members that no Feature at one end cites, so the map does not draw them. */
  callGaps: CallGap[];
  /** Every Connection, the ones with an end the map does not hold included, in the file's order. */
  connections: WorkspaceConnection[];
  /** The Externals and Connections with the revision they were read at, for an edit to build on; or why there are none. */
  state: WorkspaceMapState;
  /** The cross-member Hand-overs this Workspace's file stores, in its order, each end named as the members read now. */
  storedHandOvers: StoredHandOverView[];
};

/** A cross-member Hand-over the Workspace's file stores, with its ends named for a reader. */
export type StoredHandOverView = { handOver: CrossMemberHandOver; from: NamedHandOverEnd; to: NamedHandOverEnd };

/** The sizes the view draws a member's note in. */
export const NOTE_BOX = { width: 208, chars: 30, line: 16, padding: 10 } as const;

/** The sizes the view draws an External in: its kind above its name, its key below. */
export const EXTERNAL_BOX = { width: 184, nameChars: 22, nameLine: 18, kindLine: 16, keyLine: 16, padding: 10, maxLines: 3 } as const;

export function externalBoxHeight(name: string): number {
  const { nameChars, nameLine, kindLine, keyLine, padding, maxLines } = EXTERNAL_BOX;
  return padding * 2 + kindLine + Math.min(wrappedLines(name, nameChars), maxLines) * nameLine + keyLine;
}

/** The words on a Connection's line: its verb, and a mark when its evidence drifted. */
export function connectionLabel({ connection, verdict }: WorkspaceConnection): string {
  const verb = CONNECTION_VERB_WORDS[connection.verb];
  if (verdict?.state === "broken") return `${verb} · broken`;
  return verdict?.state === "stale" ? `${verb} · changed` : verb;
}

/** A Connection's label where it is drawn for API call requests too: how many. */
export function foldedConnectionLabel(connection: WorkspaceConnection, folded: number): string {
  return `${connectionLabel(connection)} · ${folded} ${folded === 1 ? "request" : "requests"}`;
}

/** An arrow label's size, as the Feature map sizes one. */
function labelSize(text: string) {
  const { charWidth, padding, height } = FLOW_TYPE.label;
  return { text, width: Math.ceil(text.length * charWidth) + padding, height };
}

/** A Feature's box: its name, and its top-level Feature domain on a line below when it has one. */
function featureBoxHeight(name: string, domainName: string | null): number {
  const { nameChars, nameLine, padding, maxLines, chartLine } = FLOW_TYPE.feature;
  return padding * 2 + Math.min(wrappedLines(name, nameChars), maxLines) * nameLine + (domainName ? chartLine : 0);
}

/**
 * The map as one flow: each member a frame of its Features, laid out with
 * every other member's and every hand-over at once, so the user's way through
 * the product reads left to right whichever member each step is in, and an
 * arrow across two frames is routed around the boxes in its way.
 */
async function layOutOverview(flow: WorkspaceOverview): Promise<LaidOut<WorkspaceOverview>> {
  const { frame, alone } = FLOW_TYPE;
  // A Connection's verb is its label: the one thing its line says that the boxes do not,
  // with a mark when its cited code changed or went away, so drift is seen on the map itself.
  const labels = Object.fromEntries(
    flow.arrows.flatMap((arrow) =>
      arrow.kind === "connection"
        ? [[arrow.id, arrow.folded ? foldedConnectionLabel(arrow.connection, arrow.folded) : connectionLabel(arrow.connection)] as const]
        : [],
    ),
  );
  const layout = await layoutGroupedFlow({
    groups: flow.frames.map((member) => ({
      id: frameNodeId(member.identity),
      titleHeight: frame.titleHeight,
      padding: frame.padding,
      minWidth: Math.ceil(member.name.length * frame.titleCharWidth) + 3 * frame.padding,
      boxes: [
        ...member.features.map((feature) => ({
          id: feature.id,
          width: FLOW_TYPE.feature.width,
          height: featureBoxHeight(feature.name, feature.domainName),
        })),
        ...(member.alone.length > 0 ? [{ id: aloneNodeId(member.identity), ...alone }] : []),
        ...(member.features.length === 0 && member.alone.length === 0
          ? [
              {
                id: noteNodeId(member.identity),
                width: NOTE_BOX.width,
                height: NOTE_BOX.padding * 2 + wrappedLines(member.note ?? "", NOTE_BOX.chars) * NOTE_BOX.line,
              },
            ]
          : []),
      ],
    })),
    // Outside every frame: an External is no member's.
    loose: flow.externals.map((external) => ({
      id: external.id,
      width: EXTERNAL_BOX.width,
      height: externalBoxHeight(external.name),
    })),
    arrows: flow.arrows.map((arrow) => ({
      id: arrow.id,
      from: arrow.from,
      to: arrow.to,
      ...(labels[arrow.id] ? { label: labelSize(labels[arrow.id]!) } : {}),
    })),
  });
  return { flow, layout, labels };
}

/**
 * The Workspace's map, laid out, with the Feature or External `place`
 * selects. `location` is the Workspace's save location, null for one not
 * yet moved over. Never throws for one member's fault, nor for a
 * `workspace-map.json` that cannot be used: that is reported in `state`,
 * and the members are still drawn.
 */
export async function readWorkspaceMap(
  members: readonly ResolvedMember[],
  place: WorkspaceMapPlace,
  location: string | null,
  /** The cross-member Hand-overs other Workspaces store, which this one reads between its own members too. */
  elsewhere: readonly CrossMemberHandOver[] = [],
): Promise<WorkspaceMapView> {
  // The fingerprint of each file the API calls are read from, by source root: a fold is sited only in those very bytes.
  const scanned = new Map<string, Map<string, string>>();
  const scan = (root: string) => {
    const fingerprints = new Map<string, string>();
    scanned.set(root, fingerprints);
    return readHttpSurface(root, { onScannedFile: (file, fingerprint) => fingerprints.set(file, fingerprint) });
  };
  const [own, api, state] = await Promise.all([
    readMapMembers(members),
    hasRegisteredPair(members) ? readApiCalls(members, scan) : { calls: [], members: [] },
    readWorkspaceMapState(location),
  ]);
  const held = state.status === "ok" ? state.handOvers : [];
  const stored = distinctHandOvers([...held, ...elsewhere]);
  const read = own.map((member) => (member.map ? { ...member, map: withStoredHandOvers(member.map, member.projectId, stored) } : member));
  // Every member's checkout is read once for every Connection that cites it.
  // Each checkout's cited files are read once, and a fold is sited on the very text its verdict was judged on.
  const judged = new Map<string, JudgedFiles>();
  const files = (cwd: string) => judged.get(cwd) ?? judged.set(cwd, new JudgedFiles()).get(cwd)!;
  const verdicts = state.status === "ok" ? await judgeConnections(state.connections, read, { files }) : {};
  const model = workspaceMapModel(read, api.calls, state.status === "ok" ? { ...state, verdicts } : {});
  const { selection, externalSelection, connectionSelection, missing } = workspaceMapStop(model, place);
  const selectedMember = own.find((member) => member.identity === selection?.memberIdentity);
  const sites = await readCallSites(
    model,
    (cwd) => judged.get(cwd),
    (identity) => scanned.get(members.find((member) => member.identity === identity)?.project?.path ?? ""),
  );
  const folds = foldCalls(model.calls, model.connections, sites);
  return {
    laid: await layOutOverview(workspaceOverview(model, model.externals, folds)),
    rawLaid: folds.length > 0 ? await layOutOverview(workspaceOverview(model)) : null,
    folds,
    callTotals: callTotals(model.calls, folds),
    truncatedMembers: api.members.filter((member) => member.truncated).map((member) => member.name),
    selection,
    selectionUrl: selection && selectedMember ? memberFeatureUrl(selectedMember, selection.feature) : null,
    externalSelection: externalSelection ?? null,
    connectionSelection: connectionSelection ?? null,
    missing,
    gaps: model.gaps,
    callGaps: model.callGaps,
    connections: model.connections,
    state,
    storedHandOvers: held.map((handOver) => ({ handOver, from: nameEnd(own, handOver.from), to: nameEnd(own, handOver.to) })),
  };
}
