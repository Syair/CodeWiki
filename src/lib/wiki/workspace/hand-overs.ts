/**
 * The other end of a hand-over that crosses projects, as this machine finds
 * it now. A hand-over to another **Workspace** member's Feature names it by
 * Project id and Feature id, on the side that hands over only, and is
 * stored in the `workspace-map.json` of a Workspace that holds both (or, from
 * before COD-291, in the handing-over member's own map). The app lays the
 * stored ones over each map it reads (`cross-member-hand-overs.ts`), looks
 * the target up in that project's map, and derives where a Feature is
 * reached from by reading the other members of every Workspace its project
 * is in. Nothing here is stored.
 *
 * App only, like everything that reads the registry: the Live endpoint and
 * the CLI write such a hand-over unchecked, and never show "reached from".
 */

import { getProjectByPath } from "@/lib/projects/registry";
import { readableWorkspaces, resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import { awaitWithAbort } from "@/lib/util/async";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { ForeignFeatureCheck, ForeignFeatureState } from "@/lib/wiki/map-integrator/integrate";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { featureUrl } from "@/lib/wiki/placement/reader-url";
import {
  foreignKey,
  type CrossProjectLinks,
  type ForeignFeatureView,
  type ForeignSourceView,
  type WorkspaceRef,
} from "@/lib/wiki/reader/feature-view-model";
import { withStoredHandOvers } from "./cross-member-hand-overs";
import { accessMember, memberName } from "./members";
import type { CrossMemberHandOver } from "./workspace-map-file";
import { readStoredHandOvers } from "./workspace-map-store";
import { resolveRegisteredProjectId, type ProjectIdResolution } from "./project-checkouts";

type Resolve = (id: ProjectId) => Promise<ProjectIdResolution>;

/** Another project's Feature as its map says it now, with the project's name. */
export async function lookUpForeignFeature(
  projectId: ProjectId,
  featureId: FeatureId,
  resolve: Resolve = resolveRegisteredProjectId,
): Promise<ForeignFeatureView> {
  return lookUp(projectId, featureId, resolve);
}

async function lookUp(
  projectId: ProjectId,
  featureId: FeatureId,
  resolve: Resolve,
): Promise<ForeignFeatureView> {
  const resolution = await resolve(projectId);
  if (resolution.kind === "unknown") return { state: "unregistered" };
  if (resolution.kind === "ambiguous") return { state: "ambiguous" };
  const { project, wikiDir } = resolution.checkout;
  const projectName = project.name;
  const read = await readFeatureMap(wikiDir);
  if (read.load.status !== "ok") return { state: "unreadable", projectName };
  const { map } = read.load;
  const live = findFeature(map, featureId);
  if (live) return { state: "live", projectName, name: live.name, url: featureUrl(projectId, live) };
  const retired = findRetiredFeature(map, featureId);
  if (retired) {
    return {
      state: "retired",
      projectName,
      name: retired.retired.name,
      successors: retired.successors.map((successor) => ({
        name: successor.name,
        url: featureUrl(projectId, successor),
      })),
    };
  }
  return { state: "missing", projectName };
}

/**
 * The check the Map integrator asks of a hand-over the app's write adds to
 * another project's Feature. A project that is not registered here, or that
 * several checkouts hold, cannot be checked: the hand-over is written
 * unverified rather than refused, as from the Live endpoint.
 */
export function foreignFeatureCheck(resolve: Resolve = resolveRegisteredProjectId): ForeignFeatureCheck {
  return async (projectId, featureId): Promise<ForeignFeatureState> => {
    const found = await lookUp(projectId, featureId, resolve);
    switch (found.state) {
      case "live":
        return "held";
      case "retired":
        return "retired";
      case "missing":
        return "missing";
      default:
        return "unchecked";
    }
  };
}

/**
 * Both ends of `map`'s hand-overs that cross projects: what each target is
 * now, and the Features of other Workspace members that hand over to one of
 * `map`'s, and the Workspaces whose Feature map shows its Features. `self` is
 * the project `map` belongs to; one with no Project id is named by no
 * hand-over, so nothing reaches it and no Workspace map shows it.
 */
export async function resolveCrossProjectLinks(
  map: FeatureMap,
  self: { cwd: string; projectId: ProjectId | null },
  resolve: Resolve = resolveRegisteredProjectId,
): Promise<CrossProjectLinks> {
  const wanted = new Map<string, { projectId: ProjectId; featureId: FeatureId }>();
  for (const feature of map.features) {
    for (const entry of feature.handsOverTo) {
      if ("projectId" in entry) wanted.set(foreignKey(entry.projectId, entry.featureId), entry);
    }
  }
  const targets = Object.fromEntries(
    await Promise.all(
      [...wanted].map(
        async ([key, { projectId, featureId }]) => [key, await lookUp(projectId, featureId, resolve)] as const,
      ),
    ),
  );
  if (!self.projectId) return { targets, reachedFrom: {}, workspaces: [] };
  return { targets, ...(await membership(self.cwd, self.projectId)) };
}

/** The Workspaces the project at `cwd` is a member of, and its identity in them; none for a project not registered here. */
export async function workspacesOf(cwd: string): Promise<{ identity: string | null; workspaces: Workspace[] }> {
  const identity = (await getProjectByPath(cwd))?.canonicalPath ?? null;
  if (!identity) return { identity: null, workspaces: [] };
  // A Workspace whose save location cannot be read names no members here; its own view says why.
  return { identity, workspaces: (await readableWorkspaces()).filter((workspace) => workspace.members.includes(identity)) };
}

/**
 * The cross-member Hand-overs every Workspace but `workspaceId` stores. A
 * Hand-over is stored in one Workspace and read by every Workspace that
 * holds both its members, so a Workspace's own map and diagram read these
 * beside its own file.
 */
export async function handOversStoredElsewhere(workspaceId: string, signal?: AbortSignal): Promise<CrossMemberHandOver[]> {
  const others = (await awaitWithAbort(readableWorkspaces(), signal)).filter((workspace) => workspace.id !== workspaceId);
  signal?.throwIfAborted();
  return readStoredHandOvers(others.map(({ location }) => location), signal);
}

/**
 * `map`, the map of the project at `self.cwd`, with the cross-member
 * Hand-overs from its Features that every Workspace it is in stores, so its
 * "Hands over to" reads the same before a move out of the map and after it.
 */
export async function withWorkspaceHandOvers(
  map: FeatureMap,
  self: { cwd: string; projectId: ProjectId | null },
): Promise<FeatureMap> {
  if (!self.projectId) return map;
  const { workspaces } = await workspacesOf(self.cwd);
  if (workspaces.length === 0) return map;
  return withStoredHandOvers(map, self.projectId, await readStoredHandOvers(workspaces.map(({ location }) => location)));
}

/**
 * The Workspaces the project at `cwd` is a member of, and by its Feature id
 * the other members' Features that hand over to it, wherever each Hand-over
 * is stored.
 */
async function membership(
  cwd: string,
  self: ProjectId,
): Promise<{ reachedFrom: Record<string, ForeignSourceView[]>; workspaces: WorkspaceRef[] }> {
  const { identity, workspaces } = await workspacesOf(cwd);
  if (!identity) return { reachedFrom: {}, workspaces: [] };
  const stored = await readStoredHandOvers(workspaces.map(({ location }) => location));
  const out: Record<string, ForeignSourceView[]> = {};
  const read = new Set<string>([identity]);
  for (const workspace of workspaces) {
    for (const member of await resolveWorkspaceMembers(workspace)) {
      // A project in two of its Workspaces is read once.
      if (read.has(member.identity)) continue;
      read.add(member.identity);
      const access = await accessMember(member);
      if (!access.ok) continue;
      const id = await readWikiProjectId(access.target.wikiDir);
      // Its own reader is where a source links to; a member with no Project id has none to name.
      if (id.kind !== "valid") continue;
      const loaded = await readFeatureMap(access.target.wikiDir);
      if (loaded.load.status !== "ok") continue;
      for (const feature of withStoredHandOvers(loaded.load.map, id.id, stored).features) {
        for (const entry of feature.handsOverTo) {
          if (!("projectId" in entry) || entry.projectId !== self) continue;
          (out[entry.featureId] ??= []).push({
            projectName: memberName(member),
            name: feature.name,
            url: featureUrl(id.id, feature),
          });
        }
      }
    }
  }
  return { reachedFrom: out, workspaces: workspaces.map(({ id, name }) => ({ id, name })) };
}
