/**
 * The other end of a hand-over that crosses projects, as this machine finds
 * it now. A Feature map stores a hand-over to another **Workspace** member's
 * Feature by Project id and Feature id, on the side that hands over only;
 * the app looks the target up in that project's map, and derives where a
 * Feature is reached from by reading the maps of the other members of every
 * Workspace its project is in. Nothing here is stored.
 *
 * App only, like everything that reads the registry: the Live endpoint and
 * the CLI write such a hand-over unchecked, and never show "reached from".
 */

import { getProjectByPath } from "@/lib/projects/registry";
import { readableWorkspaces, resolveWorkspaceMembers } from "@/lib/projects/workspaces";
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
import { accessMember, memberName } from "./members";
import { resolveRegisteredProjectId, type ProjectIdResolution } from "./project-checkouts";

type Resolve = (id: ProjectId) => Promise<ProjectIdResolution>;

/** Another project's Feature as its map says it now, with the project's name. */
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

/**
 * The Workspaces the project at `cwd` is a member of, and by its Feature id
 * the other members' Features that hand over to it.
 */
async function membership(
  cwd: string,
  self: ProjectId,
): Promise<{ reachedFrom: Record<string, ForeignSourceView[]>; workspaces: WorkspaceRef[] }> {
  const project = await getProjectByPath(cwd);
  const identity = project?.canonicalPath;
  if (!identity) return { reachedFrom: {}, workspaces: [] };
  // A Workspace whose save location cannot be read names no members here; its own view says why.
  const workspaces = (await readableWorkspaces()).filter((workspace) => workspace.members.includes(identity));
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
      for (const feature of loaded.load.map.features) {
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
