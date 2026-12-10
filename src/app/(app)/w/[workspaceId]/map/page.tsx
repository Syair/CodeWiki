import { resolveWorkspaceMembers, workspaceLabel } from "@/lib/projects/workspaces";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readWorkspaceMapPlace } from "@/lib/wiki/workspace/workspace-url";
import { handOversStoredElsewhere } from "@/lib/wiki/workspace/hand-overs";
import { planHandOverMove } from "@/lib/wiki/workspace/hand-over-move";
import { readWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-read";
import { openableMemberIdentities } from "@/lib/wiki/workspace/project-checkouts";
import { WorkspaceFeatureMap } from "@/components/wiki/workspace-feature-map";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { AskAboutThis } from "@/components/wiki/workspace-ask";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../scope";

// Every member's map is read off its checkout on every request: nothing of it is stored.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Feature map");
}

export default async function WorkspaceMapPage({
  params,
  searchParams,
}: {
  params: WorkspaceParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  if (!entry) return null;
  const place = readWorkspaceMapPlace(await searchParams);
  if (entry.gap) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
          <h1 className="text-2xl font-semibold [overflow-wrap:anywhere]">{workspaceLabel(entry)}: Feature map</h1>
          <WorkspaceLocationGap gap={entry.gap} />
        </div>
      </div>
    );
  }
  const { workspace } = entry;
  const members = await resolveWorkspaceMembers(workspace);
  const [view, move, openable] = await Promise.all([
    readWorkspaceMap(members, place, workspace.location, await handOversStoredElsewhere(workspace.id)),
    // What a move of the members' own cross-member Hand-overs into this Workspace would change; it writes nothing.
    planHandOverMove(workspace),
    // A member's Feature is linked by its Project id only where that id opens that very member's checkout.
    openableMemberIdentities(members),
  ]);
  return (
    <WorkspaceFeatureMap
      workspace={{ id: workspace.id, name: workspace.name }}
      view={view}
      move={move}
      openable={openable}
      // Ask about the selection: its ids go as context, and every member stays in scope.
      subjectActions={(subject) => <AskAboutThis subject={subject} />}
    />
  );
}
