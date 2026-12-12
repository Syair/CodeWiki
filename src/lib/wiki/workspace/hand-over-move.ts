/**
 * The move of the cross-member **Hand-over**s a member's own Feature map
 * still holds, from before they were stored in the **Workspace**'s
 * `workspace-map.json` (COD-291), into that file. One reviewed step per
 * Workspace: the plan says what will move and what cannot, and nothing is
 * written until the person confirms it, against the revisions they were
 * shown.
 *
 * A Hand-over moves to the Workspace the move is run from when that
 * Workspace holds both members. Two Workspaces may both hold them: the
 * person picks one by running the move from it, and every Workspace that
 * holds both reads the Hand-over wherever it is stored, so the choice
 * changes where it is kept and nothing a reader sees. One whose target
 * project is not a member here is listed as one this Workspace cannot
 * place, with the Workspaces that could, and stays where it is; so does one
 * whose own member has no Project id to name it by.
 *
 * The two files are in two places, under two locks, and no write spans
 * both. The Workspace's file is written first and the member's map second,
 * so a move stopped between them leaves the Hand-over in both places, which
 * the readers count once (`cross-member-hand-overs.ts`), and never in
 * neither. Running the move again finishes it: the Workspace already holds
 * the Hand-over, and the member's map gives it up.
 *
 * App only, as everything that reads the registry.
 */

import { OperationError } from "@/lib/outcome";
import { resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import { withdrawCrossProjectHandOvers } from "@/lib/wiki/map-integrator/integrate";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { handOversInMemberMap, nameEnd, type NamedHandOverEnd } from "./cross-member-hand-overs";
import { readWorkspaceMemberships, workspacesHolding, type WorkspaceMembership } from "./hand-over-routing";
import { lookUpForeignFeature } from "./hand-overs";
import { readLocalMapMember } from "./map-members";
import type { MapMember } from "./workspace-map";
import { NO_WORKSPACE_MAP, type CrossMemberHandOver, type WorkspaceMapRevision } from "./workspace-map-file";
import {
  addHandOvers,
  appLock,
  readWorkspaceMapFile,
  workspaceMapProblem,
  writeWorkspaceMapAt,
  type LocationLock,
} from "./workspace-map-store";

/** One end of a Hand-over as the plan names it: the Feature's name and member's where they can be read. */
export type MoveEnd = NamedHandOverEnd;

/** One Hand-over a member's map holds to another project's Feature. `member` is the identity of the member that holds it. */
export type MoveEntry = { member: string; from: MoveEnd; to: MoveEnd; unverified: boolean };

/** One that stays where it is, and why, in the reader's words. */
export type UnplacedEntry = Omit<MoveEntry, "from"> & { from: Omit<MoveEnd, "projectId"> & { projectId: ProjectId | null }; reason: string };

/** What the move would change, and the revisions it was read at, which a confirmation names. */
export type HandOverMovePlan = {
  moves: MoveEntry[];
  unplaced: UnplacedEntry[];
  basis: MoveBasis;
  /** Why the Workspace's file cannot take a move now; null when it can. */
  problem: string | null;
};

/** The revision of the Workspace's file and of each member's map that holds a move, by member identity. */
export type MoveBasis = { workspace: WorkspaceMapRevision; members: Record<string, FeatureMapRevision> };

/** What a confirmed move did: how many Hand-overs it moved, and each member whose map could not give its own up. */
export type HandOverMoveResult = {
  moved: number;
  revision: WorkspaceMapRevision;
  /** A member whose map was not written: its Hand-overs are in both places until the move is run again. */
  left: { member: string; memberName: string; message: string }[];
};

export type MoveDeps = {
  members?: (workspace: Workspace) => Promise<MapMember[]>;
  memberships?: () => Promise<WorkspaceMembership[]>;
  lock?: LocationLock;
};

const readMembers = async (workspace: Workspace) => Promise.all((await resolveWorkspaceMembers(workspace)).map(readLocalMapMember));

const end = (members: readonly MapMember[], projectId: ProjectId, featureId: FeatureId): MoveEnd =>
  nameEnd(members, { projectId, featureId });

/**
 * `end`, a Feature of a project that is not a member here, named as its own
 * registered checkout names it, when one does: the person reads which
 * project it is before deciding where the Hand-over belongs.
 */
async function nameOutside(end: MoveEnd): Promise<MoveEnd> {
  if (end.memberName !== null) return end;
  const found = await lookUpForeignFeature(end.projectId, end.featureId);
  return "projectName" in found ? { ...end, memberName: found.projectName, name: "name" in found ? found.name : null } : end;
}

/** Why a Hand-over from `member` to `to`, a project that is not a member here, is not this Workspace's to hold, naming where it could go. */
function unplacedReason(workspace: Workspace, memberships: readonly WorkspaceMembership[], member: MapMember, to: MoveEnd): string {
  const project = to.memberName ? `${to.memberName} (project ${to.projectId})` : `project ${to.projectId}`;
  const elsewhere = workspacesHolding(memberships, member.projectId!, to.projectId).filter((other) => other.id !== workspace.id);
  if (elsewhere.length > 0) {
    const names = elsewhere.map((other) => `"${other.name}"`).join(" and ");
    return `This Workspace does not hold ${project}. ${names} ${elsewhere.length === 1 ? "holds" : "hold"} both: move it from there.`;
  }
  return `No Workspace on this machine holds both ${member.name} and ${project}. It stays in ${member.name}'s Feature map.`;
}

/** What a move from `workspace` would change, read now. Writes nothing. */
export async function planHandOverMove(workspace: Workspace, deps: MoveDeps = {}): Promise<HandOverMovePlan> {
  const [members, load] = await Promise.all([
    (deps.members ?? readMembers)(workspace),
    workspace.location === null ? null : readWorkspaceMapFile(workspace.location),
  ]);
  const problem =
    load === null
      ? "This Workspace has no save location yet, so it has no workspace-map.json to move Hand-overs into. Pick a folder for it first."
      : workspaceMapProblem(load);
  const here = new Set(members.flatMap((member) => (member.projectId ? [member.projectId as string] : [])));
  let memberships: WorkspaceMembership[] | null = null;
  const others = async () => (memberships ??= await (deps.memberships ?? readWorkspaceMemberships)());

  const moves: MoveEntry[] = [];
  const unplaced: UnplacedEntry[] = [];
  const basis: MoveBasis = { workspace: load?.status === "ok" ? load.revision : NO_WORKSPACE_MAP, members: {} };
  for (const member of members) {
    if (!member.map) continue;
    if (member.projectId === null) {
      for (const feature of member.map.features) {
        for (const entry of feature.handsOverTo) {
          if (!("projectId" in entry)) continue;
          unplaced.push({
            member: member.identity,
            from: { projectId: null, featureId: feature.featureId, name: feature.name, memberName: member.name },
            to: end(members, entry.projectId, entry.featureId),
            unverified: entry.unverified === true,
            reason: `${member.name}'s wiki has no Project id, so no Workspace can name the Feature that hands over. It stays in its Feature map.`,
          });
        }
      }
      continue;
    }
    for (const held of handOversInMemberMap(member.map, member.projectId)) {
      const entry = {
        member: member.identity,
        from: end(members, held.from.projectId, held.from.featureId),
        to: end(members, held.to.projectId, held.to.featureId),
        unverified: held.unverified === true,
      };
      if (held.to.projectId === member.projectId) {
        unplaced.push({ ...entry, reason: `It names ${member.name}'s own Project id: a Hand-over inside one member stays in its Feature map.` });
      } else if (here.has(held.to.projectId)) {
        moves.push(entry);
        if (member.revision) basis.members[member.identity] = member.revision;
      } else {
        const to = await nameOutside(entry.to);
        unplaced.push({ ...entry, to, reason: unplacedReason(workspace, await others(), member, to) });
      }
    }
  }
  return { moves, unplaced, basis, problem };
}

const sameBasis = (a: MoveBasis, b: MoveBasis) =>
  a.workspace === b.workspace &&
  Object.keys(a.members).length === Object.keys(b.members).length &&
  Object.entries(a.members).every(([identity, revision]) => b.members[identity] === revision);

const stored = (entry: MoveEntry): CrossMemberHandOver => ({
  from: { projectId: entry.from.projectId, featureId: entry.from.featureId },
  to: { projectId: entry.to.projectId, featureId: entry.to.featureId },
  ...(entry.unverified ? { unverified: true as const } : {}),
});

/**
 * Move what {@link planHandOverMove} lists, once the person confirmed the
 * plan read at `seen`. Refused, with nothing written, when the Workspace's
 * file or a member's map changed since: the person is shown the plan again.
 * The Workspace's file is written first; each member's map after it, one at
 * a time, and a member whose map cannot be written is reported, its
 * Hand-overs left in both places until the move is run again.
 */
export async function moveHandOvers(workspace: Workspace, seen: MoveBasis, deps: MoveDeps = {}): Promise<HandOverMoveResult> {
  const plan = await planHandOverMove(workspace, deps);
  if (plan.problem !== null) throw new OperationError("conflict", `${plan.problem} Nothing was moved.`);
  if (!sameBasis(plan.basis, seen)) {
    throw new OperationError(
      "conflict",
      "The Workspace's map or a member's Feature map changed since the move was shown. Nothing was moved; review it again.",
    );
  }
  if (plan.moves.length === 0) return { moved: 0, revision: plan.basis.workspace, left: [] };

  const written = await writeWorkspaceMapAt(deps.lock ?? appLock(workspace.id), plan.basis.workspace, (file) =>
    addHandOvers(file, plan.moves.map(stored)),
  );

  const members = await (deps.members ?? readMembers)(workspace);
  const left: HandOverMoveResult["left"] = [];
  for (const [identity, baseRevision] of Object.entries(plan.basis.members)) {
    const member = members.find((each) => each.identity === identity);
    const name = member?.name ?? identity;
    if (!member?.wikiDir) {
      left.push({ member: identity, memberName: name, message: `${name} cannot be read now.` });
      continue;
    }
    const result = await withdrawCrossProjectHandOvers({
      wikiDir: member.wikiDir,
      // The person who confirmed the move in the web app.
      authority: "human",
      baseRevision,
      entries: plan.moves
        .filter((entry) => entry.member === identity)
        .map((entry) => ({ from: entry.from.featureId, to: { projectId: entry.to.projectId, featureId: entry.to.featureId } })),
    });
    if (!result.ok) left.push({ member: identity, memberName: name, message: result.message });
  }
  return { moved: plan.moves.length, revision: written.revision, left };
}
