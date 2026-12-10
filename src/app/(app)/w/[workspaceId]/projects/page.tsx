import { loadRegistry } from "@/lib/projects/registry";
import { WorkspaceView } from "@/components/wiki/workspace-view";
import { readSelection, workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../scope";

export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Projects");
}

export default async function WorkspaceProjectsPage({ params }: { params: WorkspaceParams }) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  if (!entry) return null;
  const [selected, registry] = await Promise.all([readSelection(entry, { diagram: false }), loadRegistry()]);
  return (
    <WorkspaceView
      section="projects"
      selected={selected}
      projects={registry.projects.map(({ path, name }) => ({ path, name }))}
    />
  );
}
