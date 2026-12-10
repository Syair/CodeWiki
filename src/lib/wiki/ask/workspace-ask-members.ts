/**
 * Workspace Ask's members as its surfaces offer them before a turn (COD-305):
 * which ones a member subset can name, and why each other one cannot be
 * searched. Read on every request from the registry and each checkout's wiki
 * policy, and stored nowhere. A turn reads membership again for itself
 * (`readAskMembers`), so this only shapes the controls.
 */

import { resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import { memberName } from "@/lib/wiki/workspace/members";
import { projectIdOpenings, readProjectCheckouts } from "@/lib/wiki/workspace/project-checkouts";
import type { WorkspaceAskMemberOption } from "./workspace-contract";
import { askMemberId } from "./workspace-scope";

export async function readWorkspaceAskMembers(
  workspace: Pick<Workspace, "id" | "members">,
): Promise<WorkspaceAskMemberOption[]> {
  const [members, checkouts] = await Promise.all([
    resolveWorkspaceMembers(workspace, { readOnly: true }),
    readProjectCheckouts(),
  ]);
  const openings = await projectIdOpenings(checkouts);
  return members.map((member): WorkspaceAskMemberOption => {
    const base = { memberId: askMemberId(workspace.id, member.identity), name: memberName(member) };
    const checkout = member.project && checkouts.find(({ project }) => project.path === member.project!.path);
    if (!checkout) {
      return { ...base, projectId: null, note: "Not registered on this machine, so its wiki cannot be searched." };
    }
    if (checkout.reading.kind !== "valid") {
      return { ...base, projectId: null, note: "Its wiki has no usable Project id, so its Pages cannot be cited." };
    }
    const opening = openings.get(checkout.project.path);
    if (opening?.kind === "self") return { ...base, projectId: checkout.reading.id, note: null };
    return {
      ...base,
      projectId: null,
      note:
        opening?.kind === "ambiguous"
          ? "Several checkouts here hold its Project id, so a citation could open the wrong one. It is not searched."
          : "Links to its Project id open another checkout, so it is not searched.",
    };
  });
}
