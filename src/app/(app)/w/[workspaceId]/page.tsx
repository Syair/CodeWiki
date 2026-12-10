import { WorkspaceView } from "@/components/wiki/workspace-view";
import { readSelection, workspaceEntry, workspaceMetadata, type WorkspaceParams } from "./scope";

// Every member is read off its checkout on every request: nothing of it is stored.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, null);
}

export default async function WorkspaceOverviewPage({ params }: { params: WorkspaceParams }) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  // The layout is naming the missing Workspace.
  if (!entry) return null;
  return <WorkspaceView section="overview" selected={await readSelection(entry, { diagram: true })} projects={[]} />;
}
