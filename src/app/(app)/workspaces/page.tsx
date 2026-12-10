import { loadRegistry } from "@/lib/projects/registry";
import { listWorkspaces, workspaceLabel } from "@/lib/projects/workspaces";
import { WorkspaceList } from "@/components/wiki/workspace-list";

// The list reads the Workspace registry and each save location on every request.
export const dynamic = "force-dynamic";

export const metadata = { title: "Workspaces" };

export default async function WorkspacesPage() {
  const [registry, workspaces] = await Promise.all([loadRegistry(), listWorkspaces()]);
  return (
    <WorkspaceList
      workspaces={workspaces.map((entry) => ({
        id: entry.id,
        name: workspaceLabel(entry),
        members: entry.workspace?.members.length ?? null,
        gap: entry.gap?.kind ?? null,
      }))}
      projects={registry.projects.map(({ path, name }) => ({ path, name }))}
    />
  );
}
