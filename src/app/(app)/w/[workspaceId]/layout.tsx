import { workspaceLabel } from "@/lib/projects/workspaces";
import { readWorkspaceAskAuthority, readWorkspaceAskMembers } from "@/lib/wiki/ask/workspace-ask-members";
import { WorkspaceMissing, WorkspaceShell } from "@/components/wiki/workspace-shell";
import { workspaceEntry, type WorkspaceParams } from "./scope";

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: WorkspaceParams;
}) {
  const { id, entry } = await workspaceEntry((await params).workspaceId);
  // An id no Workspace here holds is named as missing: falling back to another
  // Workspace would show a group the link did not name.
  if (!entry) return <WorkspaceMissing id={id} />;
  // Read with every screen: Ask's panel is over each of them. The authority is
  // the members' checkouts as this roster read them, frozen with a first question.
  const [askMembers, askAuthority] = entry.workspace
    ? await Promise.all([readWorkspaceAskMembers(entry.workspace), readWorkspaceAskAuthority(entry.workspace.id)])
    : [null, null];
  return (
    <WorkspaceShell
      workspace={{ id: entry.id, name: workspaceLabel(entry), gap: entry.gap !== null }}
      askMembers={askMembers}
      askAuthority={askAuthority}
    >
      {children}
    </WorkspaceShell>
  );
}
