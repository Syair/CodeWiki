import { realpath, stat } from "node:fs/promises";
import { sourceFingerprint } from "@/lib/code/hash";
import { OperationError } from "@/lib/outcome";
import { effectiveWikiDir } from "@/lib/projects/registry";
import { readWorkspace, resolveWorkspaceMembers, type ResolvedMember, type Workspace } from "@/lib/projects/workspaces";
import { pathIdentity } from "@/lib/util/path";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { NO_WORKSPACE_MAP, type WorkspaceMapRevision } from "./workspace-map-file";
import { readWorkspaceMapFile, workspaceMapProblem } from "./workspace-map-store";

export type WorkspaceMemberBasis = { identity: string } & (
  | { status: "ok"; projectId: ProjectId; cwd: string; wikiDir: string; featureMapRevision: FeatureMapRevision }
  | {
      status: "unavailable";
      projectId: ProjectId | null;
      cwd: string | null;
      wikiDir: string | null;
      featureMapRevision: FeatureMapRevision | null;
      problems: string[];
    }
);

export type WorkspaceBasis = {
  workspaceId: string;
  definitionFingerprint: string;
  workspaceMapRevision: WorkspaceMapRevision;
  members: WorkspaceMemberBasis[];
};

async function readBasisDirectory(location: string): Promise<string | null> {
  try {
    const path = await realpath(location);
    return (await stat(path)).isDirectory() ? path : null;
  } catch {
    return null;
  }
}

/** The map and revision used for an endpoint check must come from one read. */
export async function readWorkspaceMemberState({ identity, project }: ResolvedMember): Promise<{
  basis: WorkspaceMemberBasis;
  map: FeatureMap | null;
}> {
  if (!project) {
    return {
      basis: {
        identity, status: "unavailable", projectId: null, cwd: null, wikiDir: null, featureMapRevision: null,
        problems: [`No longer a registered project: ${identity}`],
      },
      map: null,
    };
  }
  const wiki = effectiveWikiDir(project);
  const [cwd, wikiDir] = await Promise.all([readBasisDirectory(project.path), readBasisDirectory(wiki)]);
  const problems: string[] = [];
  if (cwd === null) problems.push(`Cannot resolve the source root: ${project.path}`);
  else if (pathIdentity(cwd) !== identity) problems.push(`The registered source root changed for ${project.name}.`);

  if (wikiDir === null) {
    problems.push(`Cannot resolve the wiki dir: ${wiki}`);
    return {
      basis: { identity, status: "unavailable", projectId: null, cwd, wikiDir, featureMapRevision: null, problems },
      map: null,
    };
  }
  // Wiki policy and map bytes can change independently, including while either file has a gap.
  const [id, featureMap] = await Promise.all([readWikiProjectId(wikiDir), readFeatureMap(wikiDir)]);
  const projectId = id.kind === "valid" ? id.id : null;
  const featureMapRevision = featureMap.revision;
  if (projectId === null) problems.push(`Cannot read a valid Project id for ${project.name} (${id.kind}).`);
  if (featureMap.load.status !== "ok" && featureMap.load.status !== "missing") {
    problems.push(`Cannot read the Feature map for ${project.name} (${featureMap.load.status}).`);
  }
  const map = featureMap.load.status === "ok" ? featureMap.load.map : null;
  if (problems.length === 0 && cwd !== null && projectId !== null && featureMapRevision !== null) {
    return { basis: { identity, status: "ok", projectId, cwd, wikiDir, featureMapRevision }, map };
  }
  return { basis: { identity, status: "unavailable", projectId, cwd, wikiDir, featureMapRevision, problems }, map };
}

export async function readWorkspaceMemberBasis(member: ResolvedMember): Promise<WorkspaceMemberBasis> {
  return (await readWorkspaceMemberState(member)).basis;
}

export function workspaceDefinitionFingerprint(
  { id, name, createdAt, members }: Pick<Workspace, "id" | "name" | "createdAt" | "members">,
): string {
  // The registry already stores members by canonical identity. The location can move without changing this definition.
  return sourceFingerprint(JSON.stringify({ id, name, createdAt, members }));
}

export async function readWorkspaceDefinitionBasis(
  definition: Pick<Workspace, "id" | "name" | "createdAt" | "members">,
  location: string,
): Promise<Omit<WorkspaceBasis, "members">> {
  const map = await readWorkspaceMapFile(location);
  if (map.status !== "ok" && map.status !== "missing") throw new OperationError("conflict", workspaceMapProblem(map)!);
  return {
    workspaceId: definition.id,
    definitionFingerprint: workspaceDefinitionFingerprint(definition),
    workspaceMapRevision: map.status === "ok" ? map.revision : NO_WORKSPACE_MAP,
  };
}

/** Read the definitions and revisions a review can compare later. Each file is read independently. */
export async function readWorkspaceBasis(workspaceId: string): Promise<WorkspaceBasis> {
  const workspace = await readWorkspace(workspaceId, { readOnly: true });
  const { location } = workspace;
  if (location === null) throw new OperationError("conflict", "This Workspace has no save location yet.");
  const basis = await readWorkspaceDefinitionBasis(workspace, location);
  const resolved = await resolveWorkspaceMembers(workspace, { readOnly: true });
  return {
    ...basis,
    members: await Promise.all(resolved.map(readWorkspaceMemberBasis)),
  };
}
