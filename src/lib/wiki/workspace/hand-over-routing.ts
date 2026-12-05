/**
 * Which **Workspace** stores a cross-member **Hand-over**, as the app finds
 * it through the registry (COD-291): the one whose members include both
 * projects, each named by its **Project id**. The Live endpoint and the CLI
 * read no registry, and are pointed at one save location instead
 * (`workspace-map-agent.ts`).
 *
 * A Hand-over is stored once, in one Workspace. When the write was started
 * from a Workspace (Workspace generation) that holds both projects, it is
 * that one. Otherwise exactly one Workspace may hold both; none, or two or
 * more with nothing to choose between them, is refused by name, never
 * guessed. Every Workspace holding both projects reads it, wherever it is
 * stored (`withStoredHandOvers`).
 *
 * App only, as everything that reads the registry.
 */

import { readableWorkspaces, resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import type { CrossMemberHandOverStore, CrossMemberHandOverWrite } from "@/lib/wiki/map-integrator/integrate";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { accessMember } from "./members";
import { storeHandOvers } from "./workspace-map-store";

/** A Workspace that has a save location, with the Project ids its members read as now. */
export type WorkspaceMembership = { workspace: Workspace; projectIds: ReadonlySet<string> };

/** Every Workspace with a save location, each with its members' Project ids. One whose members cannot be read names fewer. */
export async function readWorkspaceMemberships(): Promise<WorkspaceMembership[]> {
  const workspaces = (await readableWorkspaces()).filter((workspace) => workspace.location !== null);
  return Promise.all(
    workspaces.map(async (workspace) => {
      const ids = await Promise.all(
        (await resolveWorkspaceMembers(workspace)).map(async (member) => {
          const access = await accessMember(member);
          if (!access.ok) return null;
          const id = await readWikiProjectId(access.target.wikiDir);
          return id.kind === "valid" ? (id.id as string) : null;
        }),
      );
      return { workspace, projectIds: new Set(ids.filter((id): id is string => id !== null)) };
    }),
  );
}

/** The Workspaces of `memberships` that hold both projects, in the registry's order. */
export function workspacesHolding(
  memberships: readonly WorkspaceMembership[],
  a: ProjectId,
  b: ProjectId,
): Workspace[] {
  return memberships.filter(({ projectIds }) => projectIds.has(a) && projectIds.has(b)).map(({ workspace }) => workspace);
}

export type WorkspaceChoice = { ok: true; workspace: Workspace } | { ok: false; reason: string };

const named = (workspaces: readonly Workspace[]) => workspaces.map((workspace) => `"${workspace.name}"`).join(" and ");

/**
 * The Workspace that stores a Hand-over from `from` to `to`: `preferred`
 * when it holds both, else the one Workspace that does, else a reason.
 */
export function chooseWorkspace(
  memberships: readonly WorkspaceMembership[],
  from: ProjectId,
  to: ProjectId,
  preferred: string | null = null,
): WorkspaceChoice {
  const holding = workspacesHolding(memberships, from, to);
  const chosen = holding.find((workspace) => workspace.id === preferred) ?? (holding.length === 1 ? holding[0] : undefined);
  if (chosen) return { ok: true, workspace: chosen };
  if (holding.length === 0) {
    return {
      ok: false,
      reason:
        `no Workspace on this machine holds both this project and project ${to}, so a Hand-over between them has nowhere ` +
        "to be stored. Add both to one Workspace, or leave this Hand-over out.",
    };
  }
  return {
    ok: false,
    reason:
      `the Workspaces ${named(holding)} both hold this project and project ${to}, and a Hand-over is stored in one. ` +
      "Generate from the Workspace that should hold it, or leave this Hand-over out.",
  };
}

/**
 * The app's store of the Hand-overs a Feature map write adds to another
 * project's Features, for the project whose Project id is `projectId`: each
 * routed by {@link chooseWorkspace}, `workspaceId` naming the Workspace the
 * write was started from, if any.
 */
export function appHandOverStore(input: {
  projectId: ProjectId | null;
  workspaceId?: string | null;
  memberships?: () => Promise<WorkspaceMembership[]>;
  store?: typeof storeHandOvers;
}): CrossMemberHandOverStore {
  let read: Promise<WorkspaceMembership[]> | null = null;
  const memberships = () => (read ??= (input.memberships ?? readWorkspaceMemberships)());
  const route = async (entries: readonly CrossMemberHandOverWrite[]) => {
    const known = await memberships();
    return entries.map((entry) => ({
      entry,
      choice:
        input.projectId === null
          ? ({
              ok: false,
              reason: "this project's wiki has no Project id, so no Workspace can name the Feature that hands over.",
            } as const)
          : chooseWorkspace(known, input.projectId, entry.to.projectId, input.workspaceId ?? null),
    }));
  };
  return {
    async check(entries) {
      return (await route(entries)).flatMap(({ entry, choice }) => (choice.ok ? [] : [`${entry.at}: ${choice.reason}`]));
    },
    async write(entries) {
      const byWorkspace = new Map<string, CrossMemberHandOverWrite[]>();
      for (const { entry, choice } of await route(entries)) {
        // Checked before the map was written; a Workspace that went away since is reported by the caller.
        if (!choice.ok) throw new Error(choice.reason);
        byWorkspace.set(choice.workspace.id, [...(byWorkspace.get(choice.workspace.id) ?? []), entry]);
      }
      for (const [id, routed] of byWorkspace) {
        await (input.store ?? storeHandOvers)(
          id,
          routed.map((entry) => ({
            from: { projectId: input.projectId!, featureId: entry.from },
            to: entry.to,
            ...(entry.unverified ? { unverified: true as const } : {}),
          })),
        );
      }
    },
  };
}
