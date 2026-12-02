/**
 * The **Workspace**'s Feature map as one request reads it: each member's own
 * map, read off its checkout now, and the level the URL names laid out with
 * the Feature map's layout code (`workspace-map.ts` says what each level
 * draws). Stored nowhere and asks no **Agent**. App only, as everything that
 * reads the registry.
 */

import { layoutFlow, routeBetween, type FlowLayout } from "@/lib/util/flow-layout";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { arrowLabel, FLOW_TYPE, wrappedLines, type LaidOut } from "@/lib/wiki/reader/feature-map-flow";
import type { WorkspaceMapPlace } from "./map-url";
import { accessMember, memberName } from "./members";
import {
  frameNodeId,
  noteNodeId,
  workspaceLevel,
  workspaceMapModel,
  workspaceMapStop,
  type HandOverGap,
  type MapMember,
  type WorkspaceArrow,
  type WorkspaceDomainLevel,
  type WorkspaceLevel,
  type WorkspaceSelection,
} from "./workspace-map";

export type WorkspaceMapView =
  | {
      level: "workspace";
      /** What the URL named that the map does not hold now; null when it named nothing more. */
      missing: string | null;
      laid: LaidOut<WorkspaceLevel>;
      /** Hand-overs the map holds no target for, so it does not draw them. */
      gaps: HandOverGap[];
    }
  | { level: "domain"; laid: LaidOut<WorkspaceDomainLevel>; selection: WorkspaceSelection | null };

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

function domainBoxHeight(name: string): number {
  const { nameChars, nameLine, padding, countLine } = FLOW_TYPE.domain;
  return padding * 2 + wrappedLines(name, nameChars) * nameLine + countLine;
}

function featureBoxHeight(name: string): number {
  const { nameChars, nameLine, padding, maxLines } = FLOW_TYPE.feature;
  return padding * 2 + Math.min(wrappedLines(name, nameChars), maxLines) * nameLine;
}

function labelSize(text: string) {
  const { charWidth, padding, height } = FLOW_TYPE.label;
  return { text, width: Math.ceil(text.length * charWidth + padding), height };
}

/**
 * The first level, composed as the overview of a member's map is: each
 * member's frame laid out on its own with the hand-overs inside it, the
 * frames laid out as boxes by the hand-overs between them, and a hand-over
 * between two frames routed from box to box across the gap.
 */
async function layOutWorkspace(flow: WorkspaceLevel): Promise<LaidOut<WorkspaceLevel>> {
  const { frame } = FLOW_TYPE;
  const frameOf = new Map<string, string>();
  for (const member of flow.frames) for (const domain of member.domains) frameOf.set(domain.id, member.identity);
  const insideOf = (arrow: WorkspaceArrow) => {
    const identity = frameOf.get(arrow.from);
    return identity !== undefined && identity === frameOf.get(arrow.to) ? identity : null;
  };

  const insides = await Promise.all(
    flow.frames.map((member) =>
      layoutFlow({
        boxes:
          member.domains.length > 0
            ? member.domains.map((domain) => ({ id: domain.id, width: FLOW_TYPE.domain.width, height: domainBoxHeight(domain.name) }))
            : [
                {
                  id: noteNodeId(member.identity),
                  width: NOTE_BOX.width,
                  height: NOTE_BOX.padding * 2 + wrappedLines(member.note ?? "", NOTE_BOX.chars) * NOTE_BOX.line,
                },
              ],
        arrows: flow.arrows
          .filter((arrow) => insideOf(arrow) === member.identity)
          .map((arrow) => ({ id: arrow.id, from: arrow.from, to: arrow.to })),
      }),
    ),
  );

  const between = new Map<string, { id: string; from: string; to: string }>();
  for (const arrow of flow.arrows) {
    if (insideOf(arrow) !== null) continue;
    const [from, to] = [frameNodeId(frameOf.get(arrow.from)!), frameNodeId(frameOf.get(arrow.to)!)];
    between.set(`${from}>${to}`, { id: `${from}>${to}`, from, to });
  }
  const frames = await layoutFlow({
    boxes: flow.frames.map((member, index) => ({
      id: frameNodeId(member.identity),
      width: Math.max(insides[index]!.width + 2 * frame.padding, Math.ceil(member.name.length * frame.titleCharWidth) + 3 * frame.padding),
      height: frame.titleHeight + insides[index]!.height + frame.padding,
    })),
    arrows: [...between.values()],
  });

  const boxes: FlowLayout["boxes"] = { ...frames.boxes };
  const arrows: FlowLayout["arrows"] = {};
  flow.frames.forEach((member, index) => {
    const at = frames.boxes[frameNodeId(member.identity)]!;
    const [dx, dy] = [at.x + frame.padding, at.y + frame.titleHeight];
    const inner = insides[index]!;
    for (const [id, rect] of Object.entries(inner.boxes)) boxes[id] = { ...rect, x: rect.x + dx, y: rect.y + dy };
    for (const [id, arrow] of Object.entries(inner.arrows)) {
      arrows[id] = { points: arrow.points.map(({ x, y }) => ({ x: x + dx, y: y + dy })), label: null };
    }
  });
  // The arrows that cross one gap, either way, each take a lane of their own across it.
  const crossing = flow.arrows.filter((arrow) => insideOf(arrow) === null);
  const gapOf = (arrow: WorkspaceArrow) => [frameOf.get(arrow.from)!, frameOf.get(arrow.to)!].sort().join(" ");
  for (const arrow of crossing) {
    const sharing = crossing.filter((other) => gapOf(other) === gapOf(arrow));
    const lane = (sharing.indexOf(arrow) - (sharing.length - 1) / 2) * frame.laneGap;
    arrows[arrow.id] = { points: routeBetween(boxes[arrow.from]!, boxes[arrow.to]!, lane), label: null };
  }
  return { flow, layout: { width: frames.width, height: frames.height, boxes, arrows }, labels: {} };
}

/** The second level, laid out as a member's own Feature domain is; an arrow to the edge names the Feature there. */
async function layOutDomain(flow: WorkspaceDomainLevel): Promise<LaidOut<WorkspaceDomainLevel>> {
  const edges = new Set(flow.others.map((other) => other.id));
  const labels: Record<string, string> = {};
  for (const arrow of flow.arrows) {
    if (!arrow.crosses) continue;
    const names = arrow.handOvers.map((pair) => (edges.has(arrow.from) ? pair.from.name : pair.to.name));
    labels[arrow.id] = arrowLabel(names[0]!, names.length - 1);
  }
  const layout = await layoutFlow({
    boxes: [
      ...flow.features.map((feature) => ({ id: feature.id, width: FLOW_TYPE.feature.width, height: featureBoxHeight(feature.name) })),
      ...flow.others.map((other) => ({ id: other.id, width: FLOW_TYPE.domain.width, height: domainBoxHeight(other.name) })),
    ],
    arrows: flow.arrows.map((arrow) => ({
      id: arrow.id,
      from: arrow.from,
      to: arrow.to,
      ...(labels[arrow.id] ? { label: labelSize(labels[arrow.id]!) } : {}),
    })),
  });
  return { flow, layout, labels };
}

/** The level `place` names on the Workspace's map, laid out. Never throws for one member's fault. */
export async function readWorkspaceMap(members: readonly ResolvedMember[], place: WorkspaceMapPlace): Promise<WorkspaceMapView> {
  const model = workspaceMapModel(await Promise.all(members.map(readMember)));
  const stop = workspaceMapStop(model, place);
  if (stop.level === "domain") return { level: "domain", laid: await layOutDomain(stop.domain), selection: stop.selection };
  return { level: "workspace", missing: stop.missing, laid: await layOutWorkspace(workspaceLevel(model)), gaps: model.gaps };
}
