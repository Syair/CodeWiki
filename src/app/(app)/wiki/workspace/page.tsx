import { loadRegistry } from "@/lib/projects/registry";
import { listWorkspaces, resolveWorkspaceMembers } from "@/lib/projects/workspaces";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readMemberStatuses } from "@/lib/wiki/workspace/members";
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
  const selected = workspaces.find((workspace) => workspace.id === w) ?? workspaces[0] ?? null;
  // Every member is read on its own, at this render: its status is never
  // stored, and one unreadable member is a gap in the list.
  const members = selected
    ? await readMemberStatuses(await resolveWorkspaceMembers(selected))
    : [];
  return (
    <WorkspaceView
      workspaces={workspaces.map(({ id, name }) => ({ id, name }))}
      selected={selected ? { id: selected.id, name: selected.name, members } : null}
      projects={registry.projects.map(({ path, name }) => ({ path, name }))}
      currentPath={registry.currentPath}
    />
  );
}
