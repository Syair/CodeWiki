import { WorkspaceView } from "@/components/wiki/workspace-view";
import { readSelection, workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../scope";

export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Settings");
}

export default async function WorkspaceSettingsPage({ params }: { params: WorkspaceParams }) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  if (!entry) return null;
  return <WorkspaceView section="settings" selected={await readSelection(entry, { diagram: false })} projects={[]} />;
}
