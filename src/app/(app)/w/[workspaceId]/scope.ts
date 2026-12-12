/**
 * How a Workspace route learns its Workspace: from the `/w/<workspaceId>`
 * segment and nothing else. The app's current project and the project a
 * link was followed from play no part, so two tabs on two Workspaces stay on
 * theirs, and a Workspace opens after every project it was opened from is
 * removed.
 */

import { cache } from "react";
import type { Metadata } from "next";
import {
  getWorkspace,
  resolveWorkspaceMembers,
  workspaceLabel,
  type WorkspaceListing,
} from "@/lib/projects/workspaces";
import { readMapMembers } from "@/lib/wiki/workspace/map-members";
import { readMemberCards } from "@/lib/wiki/workspace/member-cards";
import { handOversStoredElsewhere } from "@/lib/wiki/workspace/hand-overs";
import { readSystemDiagram } from "@/lib/wiki/workspace/system-diagram";
import { workspaceIdFromSegment } from "@/lib/wiki/workspace/workspace-url";
import type { GapSelection, ReadableSelection } from "@/components/wiki/workspace-view";

export type WorkspaceParams = Promise<{ workspaceId: string }>;

/**
 * The Workspace a segment names, null when none on this machine has its id.
 * One read per request: the shell and the screen inside it draw the same
 * answer even when another tab deletes the Workspace between their reads.
 */
export const workspaceEntry = cache(
  async (segment: string): Promise<{ id: string; entry: WorkspaceListing | null }> => {
    const id = workspaceIdFromSegment(segment);
    return { id, entry: await getWorkspace(id) };
  },
);

/** The tab title of one screen of the Workspace a route names. */
export async function workspaceMetadata(params: WorkspaceParams, screen: string | null): Promise<Metadata> {
  const { entry } = await workspaceEntry((await params).workspaceId);
  const name = entry ? workspaceLabel(entry) : "Workspace not found";
  return { title: screen ? `${screen} · ${name}` : name };
}

/**
 * A found Workspace as its screens draw it: every member read on its own at
 * this render, its status never stored, one unreadable member a gap in the
 * list. A save location that cannot be read names no members, so there is
 * nothing to read.
 */
export async function readSelection(
  entry: WorkspaceListing,
  { diagram }: { diagram: boolean },
): Promise<ReadableSelection | GapSelection> {
  if (!entry.workspace) return { id: entry.id, name: workspaceLabel(entry), gap: entry.gap };
  const workspace = entry.workspace;
  const resolved = await resolveWorkspaceMembers(workspace);
  const readings = readMapMembers(resolved);
  const [members, elsewhere] = await Promise.all([
    readMemberCards(resolved, readings),
    diagram ? handOversStoredElsewhere(workspace.id) : null,
  ]);
  // Stream the diagram from the same roster. Search and the member links
  // are usable while the server is still reading cross-member evidence.
  const system = elsewhere ? readSystemDiagram(resolved, workspace.location, elsewhere, readings) : null;
  return { id: workspace.id, name: workspace.name, location: workspace.location, members, system, gap: null };
}
