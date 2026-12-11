import { basename, isAbsolute, relative } from "node:path";
import { OperationError } from "@/lib/outcome";
import { readRegistry, type Project } from "@/lib/projects/registry";
import { MAX_WORKSPACE_MEMBERS, readWorkspace, type Workspace } from "@/lib/projects/workspaces";
import {
  readDefinition, readSaveLocation, sameSaveDirectory, WORKSPACE_FILE, WORKSPACE_MAP_FILE,
  type SaveDirectory, type WorkspaceDefinition,
} from "@/lib/projects/workspace-location";
import { pathIdentity } from "@/lib/util/path";
import { userStateDir } from "@/lib/util/user-state";
import { parseFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { readProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath, WIKI_DIR, WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { NO_WORKSPACE_MAP, parseWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-file";
import { workspaceDefinitionFingerprint } from "@/lib/wiki/workspace/workspace-basis";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import { ImpactGit } from "./git";
import type { ImpactCoverage, ImpactMember, ImpactTarget } from "./schema";
import { checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { assertImpactDirectory, compareText, digest, ImpactSnapshot, MAX_MAP_BYTES,
  readDirectImpactDirectory, readExact, readImpactDirectory, safePath, type ImpactDirectory, type ScanBudget } from "./snapshot";

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_DEFINITION_BYTES = 128 * 1024;

export type ImpactSaveLocation = { directory: ImpactDirectory; definition: WorkspaceDefinition };

export type ImpactScopeMember = {
  identity: string;
  info: ImpactMember;
  git: ImpactGit | null;
  source: ImpactSnapshot | null;
  wiki: ImpactSnapshot | null;
  metadata: ImpactSnapshot | null;
  map: FeatureMap | null;
  /**
   * The opaque token of the source and wiki directories this analysis pinned
   * (`checkoutToken`), null without a Project id or wiki. Kept beside `info`,
   * never in it: it is no part of the V1 snapshot digest, and a summary carries
   * it only when its request asks (`include: ["checkoutTokens"]`).
   */
  checkoutToken: string | null;
};

export type ImpactScope = {
  workspace: Workspace;
  members: ImpactScopeMember[];
  byProject: ReadonlyMap<string, ImpactScopeMember>;
  selected: ImpactScopeMember;
  workspaceMap: WorkspaceMapState;
  workspaceMapFingerprint: string | null;
  definitionFingerprint: string;
  saveDirectory: ImpactDirectory | null;
};

export function workspaceImpactMemberId(workspaceId: string, identity: string): string {
  return "im_" + digest([workspaceId, identity]);
}

export function memberTarget(member: ImpactScopeMember): ImpactTarget {
  return { kind: "member", memberId: member.info.id, projectId: member.info.projectId };
}

async function metadataText(directory: SaveDirectory, name: string, limit: number, signal: AbortSignal): Promise<string> {
  await assertImpactDirectory(directory, signal);
  const file = await readExact(directory.path, name, limit, signal);
  await assertImpactDirectory(directory, signal);
  if (file.kind === "ok") return file.text;
  const code = {
    missing: "ENOENT", unsafe: "unsafe path or link", unreadable: "unreadable", limit: "metadata byte limit exceeded",
  }[file.kind];
  throw Object.assign(new OperationError("conflict", `Cannot read ${name} (${code}).`), { code });
}

function matchesRegistration(project: Project, identity: string, directory: SaveDirectory): boolean {
  if (pathIdentity(directory.path) !== identity) return false;
  const pin = project.registeredRoot;
  // An unpinned registration reaches here only through a direct path.
  if (pin === undefined) return true;
  return !!pin && pin.path === directory.path && pin.device === String(directory.device) && pin.inode === String(directory.inode);
}

async function pinSaveLocation(path: string, signal: AbortSignal): Promise<ImpactDirectory | null> {
  const directory = isAbsolute(path) ? await readImpactDirectory(path, signal) : null;
  return directory && { ...directory, registeredPath: path };
}

/** The agent-selected directory supplies one bounded definition snapshot. */
export async function readImpactSaveLocation(path: string, signal: AbortSignal): Promise<ImpactSaveLocation> {
  const directory = await pinSaveLocation(path, signal);
  if (!directory) throw new OperationError("not-found", "The explicit Workspace save directory is unavailable.");
  const text = await metadataText(directory, WORKSPACE_FILE, MAX_DEFINITION_BYTES, signal);
  const read = await readSaveLocation(directory.path, async () => text);
  signal.throwIfAborted();
  if (!read.ok) throw new OperationError("conflict", "The Workspace definition is invalid or unsupported.");
  return { directory, definition: read.definition };
}

export async function loadImpactScope(
  workspaceId: string, selector: string, budget: ScanBudget, coverage: ImpactCoverage[], signal: AbortSignal,
  selectedLocation?: ImpactSaveLocation,
): Promise<ImpactScope> {
  const stateDir = await readImpactDirectory(userStateDir(), signal);
  if (!stateDir) throw new OperationError("not-found", "The Workspace registry directory is unavailable.");
  const readState = (path: string) => metadataText(stateDir, basename(path), MAX_REGISTRY_BYTES, signal);
  const save: { directory: ImpactDirectory | null } = { directory: null };
  const workspace = await readWorkspace(workspaceId, {
    readOnly: true,
    readIndexText: readState,
    readLocated: async (location, id) => {
      const directory = await pinSaveLocation(location, signal);
      if (!directory) throw new OperationError("conflict", "The Workspace save directory is unavailable.");
      save.directory = directory;
      if (selectedLocation) {
        await assertImpactDirectory(selectedLocation.directory, signal);
        if (!sameSaveDirectory(directory, selectedLocation.directory) || selectedLocation.definition.id !== id) {
          throw new OperationError("conflict", "The explicit save directory does not match the registered Workspace.");
        }
        return { ok: true, definition: selectedLocation.definition };
      }
      const text = await metadataText(directory, WORKSPACE_FILE, MAX_DEFINITION_BYTES, signal);
      const read = await readDefinition(directory.path, id, async () => text);
      if (!read.ok) throw new OperationError("conflict", "The registered Workspace definition is invalid or names another Workspace.");
      return read;
    },
  });
  signal.throwIfAborted();
  if (selectedLocation && !save.directory) {
    throw new OperationError("conflict", "The Workspace has no registered save directory.");
  }
  if (workspace.members.length > MAX_WORKSPACE_MEMBERS || new Set(workspace.members).size !== workspace.members.length) {
    throw new OperationError("conflict", "The Workspace member list exceeds its bound or contains duplicate checkouts.");
  }
  const { projects } = await readRegistry({ readText: readState, identity: "stored" });
  const registered = new Map<string, Project | null>();
  for (const project of projects) {
    const key = project.canonicalPath;
    if (key) registered.set(key, registered.has(key) ? null : project);
  }
  signal.throwIfAborted();
  const members: ImpactScopeMember[] = [];
  for (const identity of [...workspace.members].sort(compareText)) {
    const project = registered.get(identity);
    const id = workspaceImpactMemberId(workspaceId, identity);
    const info: ImpactMember = {
      id, projectId: null, name: (typeof project?.name === "string" ? project.name : basename(identity) || identity).slice(0, 120),
      checkout: "unavailable", mapRevision: null,
      revision: { commit: null, dirty: null, dirtyStatusHash: null, scannedContentHash: null },
    };
    const member: ImpactScopeMember = {
      identity, info, git: null, source: null, wiki: null, metadata: null, map: null, checkoutToken: null,
    };
    members.push(member);
    if (!project) {
      if (project === null) info.checkout = "ambiguous";
      coverage.push({ stage: "scope", status: "unavailable",
        code: project === null ? "ambiguous-registered-root" : "member-not-registered", memberId: id });
      continue;
    }
    const root = project.registeredRoot === undefined
      ? await readDirectImpactDirectory(project.path, signal)
      : await readImpactDirectory(project.path, signal);
    if (root === "linked") {
      coverage.push({ stage: "scope", status: "unavailable", code: "member-registration-link-without-pin-reregister", memberId: id });
      continue;
    }
    if (!root || !matchesRegistration(project, identity, root)) {
      coverage.push({ stage: "scope", status: "unavailable", code: "member-source-missing-or-moved", memberId: id });
      continue;
    }
    const directory = { ...root, registeredPath: project.path };
    member.git = new ImpactGit(root.path, signal, directory);
    info.revision.commit = await member.git.checkout();
    member.source = new ImpactSnapshot(root.path, budget, signal, directory);
    if (info.revision.commit) info.checkout = "resolved";
    else coverage.push({ stage: "scope", status: "unavailable", code: "checkout-revision-unavailable", memberId: id });

    // A registry override is an explicit WikiTarget. The in-repo default may
    // never be redirected by a checkout-controlled symlink or junction.
    const defaultWiki = project.outputPath ? null : await safePath(root.path, WIKI_DIR, signal);
    const wiki = project.outputPath ?? (defaultWiki?.kind === "ok" ? defaultWiki.path : null);
    const wikiDir = wiki ? await readImpactDirectory(wiki, signal) : null;
    if (!wikiDir || (!project.outputPath && wikiDir.path !== wiki)) {
      coverage.push({ stage: "references", status: "unavailable", code: "wiki-and-feature-map-missing-or-unsafe", memberId: id });
      continue;
    }
    member.wiki = new ImpactSnapshot(wikiDir.path, budget, signal, wikiDir);
    member.metadata = new ImpactSnapshot(wikiDir.path, { files: 2, entries: 0, bytes: 2 * MAX_MAP_BYTES }, signal, wikiDir);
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
    // Names the very checkout this analysis read, for a reader to open no other.
    else member.checkoutToken = checkoutToken(info.projectId, root, wikiDir);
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
  const mapDir = save.directory;
  let workspaceMapFingerprint: string | null = null;
  if (mapDir) {
    const snapshot = new ImpactSnapshot(mapDir.path, { files: 1, entries: 0, bytes: MAX_MAP_BYTES }, signal, mapDir);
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

  return { workspace, members, byProject, selected, workspaceMap, workspaceMapFingerprint, saveDirectory: mapDir,
    definitionFingerprint: workspaceDefinitionFingerprint({ ...workspace, members: [...workspace.members].sort(compareText) }) };
}

export function wikiPathInCheckout(member: ImpactScopeMember): string | null {
  if (!member.source || !member.wiki) return null;
  const path = relative(member.source.root, member.wiki.root).replace(/\\/g, "/");
  return path && !isAbsolute(path) && path !== ".." && !path.startsWith("../") ? path : null;
}
