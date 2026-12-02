/**
 * The **Workspace**'s Feature map as one request reads it: each member's own
 * map and the **API call**s between the members, read off their checkouts
 * now, laid out with the Feature map's layout code (`workspace-map.ts` says
 * what it draws). Stored nowhere and asks no
 * **Agent**. App only, as everything that reads the registry.
 */

import { layoutGroupedFlow } from "@/lib/util/flow-layout";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { FLOW_TYPE, wrappedLines, type LaidOut } from "@/lib/wiki/reader/feature-map-flow";
import type { WorkspaceMapPlace } from "./map-url";
import { readApiCalls } from "./api-calls";
import { accessMember, memberName } from "./members";
import {
  aloneNodeId,
  frameNodeId,
  noteNodeId,
  workspaceMapModel,
  workspaceMapStop,
  workspaceOverview,
  type CallGap,
  type HandOverGap,
  type MapMember,
  type WorkspaceOverview,
  type WorkspaceSelection,
} from "./workspace-map";

export type WorkspaceMapView = {
  laid: LaidOut<WorkspaceOverview>;
  selection: WorkspaceSelection | null;
  /** What the URL named that the map does not hold now; null when it named nothing more. */
  missing: string | null;
  /** Hand-overs the map holds no target for, so it does not draw them. */
  gaps: HandOverGap[];
  /** Requests between two members that no Feature at one end cites, so the map does not draw them. */
  callGaps: CallGap[];
};

/** The sizes the view draws a member's note in. */
export const NOTE_BOX = { width: 208, chars: 30, line: 16, padding: 10 } as const;

async function readMember(resolved: ResolvedMember): Promise<MapMember> {
  const name = memberName(resolved);
  const access = await accessMember(resolved);
  if (!access.ok) return { identity: resolved.identity, name, projectId: null, map: null, note: access.gap.message };
  const [id, loaded] = await Promise.all([readWikiProjectId(access.target.wikiDir), readFeatureMap(access.target.wikiDir)]);
  const projectId = id.kind === "valid" ? id.id : null;
  const map = loaded.load.status === "ok" ? loaded.load.map : null;
  const note =
    projectId === null
      ? "Its wiki has no Project id, so no hand-over can name its Features."
      : loaded.load.status === "missing"
        ? "It has no Feature map yet."
        : map === null
          ? "Its Feature map cannot be read."
          : null;
  return { identity: resolved.identity, name, projectId, map, note };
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
    arrows: flow.arrows.map((arrow) => ({ id: arrow.id, from: arrow.from, to: arrow.to })),
  });
  return { flow, layout, labels: {} };
}

/** The Workspace's map, laid out, with the Feature `place` selects. Never throws for one member's fault. */
export async function readWorkspaceMap(members: readonly ResolvedMember[], place: WorkspaceMapPlace): Promise<WorkspaceMapView> {
  const [read, api] = await Promise.all([Promise.all(members.map(readMember)), readApiCalls(members)]);
  const model = workspaceMapModel(read, api.calls);
  const { selection, missing } = workspaceMapStop(model, place);
  return {
    laid: await layOutOverview(workspaceOverview(model)),
    selection,
    missing,
    gaps: model.gaps,
    callGaps: model.callGaps,
  };
}
