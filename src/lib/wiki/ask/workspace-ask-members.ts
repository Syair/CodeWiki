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
import type { WorkspaceAskCitation } from "@/lib/wiki/workspace/workspace-url";
import { parseReaderUrl } from "@/lib/wiki/placement/reader-url";
import type { WorkspaceAskMemberOption } from "./workspace-contract";
import { askMemberId } from "./workspace-scope";

/**
 * Where a cited Page opens now (COD-305): its own canonical address, read
 * again at the moment it is followed, only while its Project id opens the
 * checkout of the member that supplied it. Otherwise why it does not, so a
 * citation never opens another checkout that holds, or was rebound to, its id.
 */
export async function resolveWorkspaceAskCitation(
  workspace: Pick<Workspace, "id" | "members">,
  citation: WorkspaceAskCitation,
): Promise<{ kind: "open"; url: string } | { kind: "refused"; reason: string }> {
  const target = parseReaderUrl(citation.url);
  if (target.kind !== "canonical" || target.projectId !== citation.projectId || target.target.kind !== "page") {
    return { kind: "refused", reason: "This is not the address of a Page under the cited project." };
  }
  const member = (await readWorkspaceAskMembers(workspace)).find(({ memberId }) => memberId === citation.memberId);
  if (!member) return { kind: "refused", reason: "The project that supplied this Page is no longer in this Workspace." };
  if (member.projectId !== citation.projectId || member.note !== null) {
    return {
      kind: "refused",
      reason: `${member.name}'s Project id no longer opens the checkout this answer read, so the Page is not opened: its address would open another checkout.`,
    };
  }
  return { kind: "open", url: citation.url };
}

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
