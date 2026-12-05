import { notFound } from "next/navigation";
import { getWorkspace, resolveWorkspaceMembers, workspaceLabel } from "@/lib/projects/workspaces";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readWorkspaceMapPlace, WORKSPACE_MAP_PATH } from "@/lib/wiki/workspace/map-url";
import { handOversStoredElsewhere } from "@/lib/wiki/workspace/hand-overs";
import { planHandOverMove } from "@/lib/wiki/workspace/hand-over-move";
import { readWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-read";
import { WorkspaceFeatureMap } from "@/components/wiki/workspace-feature-map";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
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
  const entry = id === null ? null : await getWorkspace(id);
  // A map belongs to one Workspace: a URL that names none, or one deleted since, has nothing to draw.
  if (!entry) notFound();
  if (entry.gap) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-5 pb-24 pt-10 sm:px-8">
          <h1 className="text-2xl font-semibold">{workspaceLabel(entry)}: Feature map</h1>
          <WorkspaceLocationGap gap={entry.gap} />
        </div>
      </div>
    );
  }
  const { workspace } = entry;
  const [view, move] = await Promise.all([
    readWorkspaceMap(await resolveWorkspaceMembers(workspace), place, workspace.location, await handOversStoredElsewhere(workspace.id)),
    // What a move of the members' own cross-member Hand-overs into this Workspace would change; it writes nothing.
    planHandOverMove(workspace),
  ]);
  return <WorkspaceFeatureMap workspace={{ id: workspace.id, name: workspace.name }} view={view} move={move} />;
}
