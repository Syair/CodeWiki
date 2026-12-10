import { workspaceLabel } from "@/lib/projects/workspaces";
import { readWorkspaceAskRoster } from "@/lib/wiki/ask/workspace-ask-members";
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
  // Read with every screen: Ask's panel is over each of them. The members and
  // the authority a first question freezes come from one read, never two.
  const roster = entry.workspace ? await readWorkspaceAskRoster(entry.workspace) : null;
  const askMembers = roster?.members ?? null;
  const askAuthority = roster?.authority ?? null;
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
