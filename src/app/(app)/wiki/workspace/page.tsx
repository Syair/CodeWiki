import { loadRegistry } from "@/lib/projects/registry";
import { listWorkspaces, resolveWorkspaceMembers, workspaceLabel } from "@/lib/projects/workspaces";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readMemberStatuses } from "@/lib/wiki/workspace/members";
import { handOversStoredElsewhere } from "@/lib/wiki/workspace/hand-overs";
import { readSystemDiagram } from "@/lib/wiki/workspace/system-diagram";
import { WorkspaceView } from "@/components/wiki/workspace-view";
import { servedScope, type ReaderParams } from "../scope";

export const dynamic = "force-dynamic";

export const metadata = { title: "Workspace" };

export default async function WorkspacePage({
  params,
  searchParams,
}: {
  params: ReaderParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const query = await searchParams;
  if (!(await servedScope(params, { wikiUrl: "/wiki/workspace", searchParams: query }))) {
    return null;
  }
  const { w } = query;
  const [registry, workspaces] = await Promise.all([loadRegistry(), listWorkspaces()]);
  // An id that names no workspace (deleted in another tab) falls back to the
  // first one rather than to an empty view.
  const entry = workspaces.find((workspace) => workspace.id === w) ?? workspaces[0] ?? null;
  const readable = entry?.workspace ?? null;
  // Every member is read on its own, at this render: its status is never
  // stored, and one unreadable member is a gap in the list. A save location
  // that cannot be read names no members, so there is nothing to read.
  const resolved = readable ? await resolveWorkspaceMembers(readable) : [];
  const [members, system] = await Promise.all([
    readMemberStatuses(resolved),
    readable ? readSystemDiagram(resolved, readable.location, await handOversStoredElsewhere(readable.id)) : null,
  ]);
  return (
    <WorkspaceView
      workspaces={workspaces.map((workspace) => ({ id: workspace.id, name: workspaceLabel(workspace) }))}
      selected={
        entry === null
          ? null
          : readable
            ? { id: readable.id, name: readable.name, location: readable.location, members, system: system!, gap: null }
            : { id: entry.id, name: workspaceLabel(entry), gap: entry.gap! }
      }
      projects={registry.projects.map(({ path, name }) => ({ path, name }))}
      currentPath={registry.currentPath}
    />
  );
}
