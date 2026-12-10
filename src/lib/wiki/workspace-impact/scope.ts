import { isAbsolute, relative, resolve } from "node:path";
import { OperationError } from "@/lib/outcome";
import { effectiveWikiDir } from "@/lib/projects/registry";
import { MAX_WORKSPACE_MEMBERS, readWorkspace, resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import { WORKSPACE_MAP_FILE } from "@/lib/projects/workspace-location";
import { pathIdentity } from "@/lib/util/path";
import { parseFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { readProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath, WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { memberName } from "@/lib/wiki/workspace/members";
import { NO_WORKSPACE_MAP, parseWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-file";
import { workspaceDefinitionFingerprint } from "@/lib/wiki/workspace/workspace-basis";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import { ImpactGit } from "./git";
import type { ImpactCoverage, ImpactMember, ImpactTarget } from "./schema";
import { canonicalDirectory, compareText, digest, ImpactSnapshot, MAX_MAP_BYTES, safePath, type ScanBudget } from "./snapshot";

export type ImpactScopeMember = {
  identity: string;
  info: ImpactMember;
  git: ImpactGit | null;
  source: ImpactSnapshot | null;
  wiki: ImpactSnapshot | null;
  metadata: ImpactSnapshot | null;
  map: FeatureMap | null;
};

export type ImpactScope = {
  workspace: Workspace;
  members: ImpactScopeMember[];
  byProject: ReadonlyMap<string, ImpactScopeMember>;
  selected: ImpactScopeMember;
  workspaceMap: WorkspaceMapState;
  workspaceMapFingerprint: string | null;
  definitionFingerprint: string;
};

export function workspaceImpactMemberId(workspaceId: string, identity: string): string {
  return "im_" + digest([workspaceId, identity]);
}

export function memberTarget(member: ImpactScopeMember): ImpactTarget {
  return { kind: "member", memberId: member.info.id, projectId: member.info.projectId };
}

export async function loadImpactScope(
  workspaceId: string, selector: string, budget: ScanBudget, coverage: ImpactCoverage[], signal: AbortSignal,
): Promise<ImpactScope> {
  const workspace = await readWorkspace(workspaceId, { readOnly: true });
  signal.throwIfAborted();
  if (workspace.members.length > MAX_WORKSPACE_MEMBERS || new Set(workspace.members).size !== workspace.members.length) {
    throw new OperationError("conflict", "The Workspace member list exceeds its bound or contains duplicate checkouts.");
  }
  const resolved = await resolveWorkspaceMembers(workspace, { readOnly: true });
  signal.throwIfAborted();
  const members: ImpactScopeMember[] = [];
  for (const entry of resolved.sort((a, b) => compareText(a.identity, b.identity))) {
    const { project, identity } = entry;
    const id = workspaceImpactMemberId(workspaceId, identity);
    const info: ImpactMember = {
      id, projectId: null, name: memberName(entry).slice(0, 120), checkout: "unavailable", mapRevision: null,
      revision: { commit: null, dirty: null, dirtyStatusHash: null, scannedContentHash: null },
    };
    const member: ImpactScopeMember = { identity, info, git: null, source: null, wiki: null, metadata: null, map: null };
    members.push(member);
    if (!project) {
      coverage.push({ stage: "scope", status: "unavailable", code: "member-not-registered", memberId: id });
      continue;
    }
    const root = await canonicalDirectory(project.path, signal);
    const rootMatches = root !== null && pathIdentity(root) === identity;
    if (rootMatches) {
      member.git = new ImpactGit(root, signal);
      info.revision.commit = await member.git.checkout();
      member.source = new ImpactSnapshot(root, budget, signal);
      if (info.revision.commit) info.checkout = "resolved";
      else coverage.push({ stage: "scope", status: "unavailable", code: "checkout-revision-unavailable", memberId: id });
    } else {
      coverage.push({ stage: "scope", status: "unavailable", code: "member-source-missing-or-moved", memberId: id });
    }

    // A registry override is an explicit WikiTarget. The in-repo default may
    // never be redirected by a checkout-controlled symlink or junction.
    const wiki = effectiveWikiDir(project);
    const safeWiki = project.outputPath ? await canonicalDirectory(wiki, signal)
      : rootMatches ? await safePath(root, ".codewiki", signal) : null;
    const wikiDir = typeof safeWiki === "string" ? safeWiki : safeWiki?.kind === "ok" ? safeWiki.path : null;
    if (!wikiDir) {
      coverage.push({ stage: "references", status: "unavailable", code: "wiki-and-feature-map-missing-or-unsafe", memberId: id });
      continue;
    }
    member.wiki = new ImpactSnapshot(wikiDir, budget, signal);
    member.metadata = new ImpactSnapshot(wikiDir, { files: 2, entries: 0, bytes: 2 * MAX_MAP_BYTES }, signal);
    const policy = await member.metadata.read(WIKI_POLICY_FILE, 64 * 1024);
    if (policy.kind === "ok") {
      try {
        const reading = readProjectId(JSON.parse(policy.text));
        if (reading.kind === "valid") info.projectId = reading.id;
      } catch {
        // A malformed policy cannot establish Project identity.
      }
    }
    if (!info.projectId) coverage.push({ stage: "scope", status: "unavailable", code: "project-id-unavailable", memberId: id });
    const mapFile = await member.metadata.read(featureMapPath(""), MAX_MAP_BYTES);
    if (mapFile.kind === "ok") {
      info.mapRevision = mapFile.hash;
      const map = parseFeatureMap(mapFile.text);
      if (map.status === "ok") member.map = map.map;
      else coverage.push({
        stage: "references", status: map.status === "unsupported-version" ? "unsupported" : "unavailable",
        code: "feature-map-" + map.status, memberId: id,
      });
    } else {
      coverage.push({
        stage: "references", status: mapFile.kind === "limit" ? "truncated" : "unavailable",
        code: "feature-map-" + mapFile.kind, memberId: id,
      });
    }
  }

  const counts = new Map<string, number>();
  for (const { info: { projectId } } of members) if (projectId) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
  const byProject = new Map<string, ImpactScopeMember>();
  for (const member of members) {
    const { info } = member;
    if (!info.projectId) continue;
    if (counts.get(info.projectId) === 1) byProject.set(info.projectId, member);
    else {
      info.checkout = "ambiguous";
      coverage.push({ stage: "scope", status: "unavailable", code: "ambiguous-project-checkout", memberId: info.id });
    }
  }
  if ((counts.get(selector) ?? 0) > 1) throw new OperationError("conflict", "The Project id matches several Workspace checkouts. Select an explicit member id.");
  const selected = members.find(({ info }) => info.id === selector) ?? byProject.get(selector);
  if (!selected) throw new OperationError("not-found", "The selected member does not belong to this Workspace.");

  let workspaceMap: WorkspaceMapState = { status: "no-location", message: "No Workspace map could be read." };
  const mapDir = workspace.location ? await canonicalDirectory(workspace.location, signal) : null;
  let workspaceMapFingerprint: string | null = null;
  if (mapDir && pathIdentity(mapDir) === pathIdentity(resolve(workspace.location!))) {
    const snapshot = new ImpactSnapshot(mapDir, { files: 1, entries: 0, bytes: MAX_MAP_BYTES }, signal);
    const file = await snapshot.read(WORKSPACE_MAP_FILE, MAX_MAP_BYTES);
    workspaceMapFingerprint = snapshot.fingerprint();
    if (file.kind === "ok") {
      const result = parseWorkspaceMap(file.text);
      if (result.status === "ok") workspaceMap = { status: "ok", ...result.file, revision: file.hash };
      else coverage.push({
        stage: "relationships", status: result.status === "unsupported-version" ? "unsupported" : "unavailable",
        code: "workspace-map-" + result.status,
      });
    } else if (file.kind === "missing") {
      workspaceMap = { status: "ok", externals: [], connections: [], handOvers: [], revision: NO_WORKSPACE_MAP };
    } else {
      coverage.push({ stage: "relationships", status: file.kind === "limit" ? "truncated" : "unavailable", code: "workspace-map-" + file.kind });
    }
  } else {
    coverage.push({ stage: "relationships", status: "unavailable", code: "workspace-map-location-unavailable" });
  }

  return { workspace, members, byProject, selected, workspaceMap, workspaceMapFingerprint,
    definitionFingerprint: workspaceDefinitionFingerprint({ ...workspace, members: [...workspace.members].sort(compareText) }) };
}

export function wikiPathInCheckout(member: ImpactScopeMember): string | null {
  if (!member.source || !member.wiki) return null;
  const path = relative(member.source.root, member.wiki.root).replace(/\\/g, "/");
  return path && !isAbsolute(path) && path !== ".." && !path.startsWith("../") ? path : null;
}
