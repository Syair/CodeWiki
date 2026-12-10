import { workspaceLabel } from "@/lib/projects/workspaces";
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
  return (
    <WorkspaceShell workspace={{ id: entry.id, name: workspaceLabel(entry), gap: entry.gap !== null }}>
      {children}
    </WorkspaceShell>
  );
}
