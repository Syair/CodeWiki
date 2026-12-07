import { realpath } from "node:fs/promises";
import { sourceFingerprint } from "@/lib/code/hash";
import { OperationError } from "@/lib/outcome";
import { readWorkspace, resolveWorkspaceMembers, type ResolvedMember } from "@/lib/projects/workspaces";
import { pathIdentity } from "@/lib/util/path";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { accessMember } from "./members";
import { NO_WORKSPACE_MAP, type WorkspaceMapRevision } from "./workspace-map-file";
import { readWorkspaceMapFile, workspaceMapProblem } from "./workspace-map-store";

export type WorkspaceMemberBasis = { identity: string } & (
  | { status: "ok"; projectId: ProjectId; cwd: string; wikiDir: string; featureMapRevision: FeatureMapRevision }
  | { status: "unavailable"; problem: string }
);

export type WorkspaceBasis = {
  workspaceId: string;
  definitionFingerprint: string;
  workspaceMapRevision: WorkspaceMapRevision;
  members: WorkspaceMemberBasis[];
};

async function readMemberBasis(member: ResolvedMember): Promise<WorkspaceMemberBasis> {
  const { identity } = member;
  const unavailable = (problem: string): WorkspaceMemberBasis => ({ identity, status: "unavailable", problem });
  const access = await accessMember(member);
  if (!access.ok) return unavailable(access.gap.message);

  let cwd: string, wikiDir: string;
  try {
    [cwd, wikiDir] = await Promise.all([realpath(access.target.cwd), realpath(access.target.wikiDir)]);
  } catch {
    return unavailable(`Cannot resolve the source root and wiki dir for ${access.project.name}.`);
  }
  if (pathIdentity(cwd) !== identity) return unavailable(`The registered source root changed for ${access.project.name}.`);

  const [id, featureMap] = await Promise.all([readWikiProjectId(wikiDir), readFeatureMap(wikiDir)]);
  if (id.kind !== "valid") return unavailable(`Cannot read a valid Project id for ${access.project.name}.`);
  if (featureMap.revision === null || (featureMap.load.status !== "ok" && featureMap.load.status !== "missing")) {
    return unavailable(`Cannot read the Feature map for ${access.project.name} (${featureMap.load.status}).`);
  }
  return { identity, status: "ok", projectId: id.id, cwd, wikiDir, featureMapRevision: featureMap.revision };
}

/** Read the definitions and revisions a review can compare later. Each file is read independently. */
export async function readWorkspaceBasis(workspaceId: string): Promise<WorkspaceBasis> {
  const { id, name, createdAt, members, location } = await readWorkspace(workspaceId, { readOnly: true });
  if (location === null) throw new OperationError("conflict", "This Workspace has no save location yet.");
  const map = await readWorkspaceMapFile(location);
  if (map.status !== "ok" && map.status !== "missing") throw new OperationError("conflict", workspaceMapProblem(map)!);

  const resolved = await resolveWorkspaceMembers({ members }, { readOnly: true });
  return {
    workspaceId: id,
    // The registry already stores members by canonical identity. The location can move without changing this definition.
    definitionFingerprint: sourceFingerprint(JSON.stringify({ id, name, createdAt, members })),
    workspaceMapRevision: map.status === "ok" ? map.revision : NO_WORKSPACE_MAP,
    members: await Promise.all(resolved.map(readMemberBasis)),
  };
}
