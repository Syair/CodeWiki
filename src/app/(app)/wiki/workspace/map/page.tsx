import { notFound } from "next/navigation";
import { listWorkspaces, resolveWorkspaceMembers } from "@/lib/projects/workspaces";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readWorkspaceMapPlace, WORKSPACE_MAP_PATH } from "@/lib/wiki/workspace/map-url";
import { readWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-read";
import { WorkspaceFeatureMap } from "@/components/wiki/workspace-feature-map";
import { servedScope, type ReaderParams } from "../../scope";

// Every member's map is read off its checkout on every request: nothing of it is stored.
export const dynamic = "force-dynamic";

export const metadata = { title: "Workspace Feature map" };

export default async function WorkspaceMapPage({
  params,
  searchParams,
}: {
  params: ReaderParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const query = await searchParams;
  if (!(await servedScope(params, { wikiUrl: WORKSPACE_MAP_PATH, searchParams: query }))) {
    return null;
  }
  const { workspace: id, place } = readWorkspaceMapPlace(query);
  const workspace = (await listWorkspaces()).find((entry) => entry.id === id);
  // A map belongs to one Workspace: a URL that names none, or one deleted since, has nothing to draw.
  if (!workspace) notFound();
  const view = await readWorkspaceMap(await resolveWorkspaceMembers(workspace), place);
  return <WorkspaceFeatureMap workspace={{ id: workspace.id, name: workspace.name }} view={view} />;
}
