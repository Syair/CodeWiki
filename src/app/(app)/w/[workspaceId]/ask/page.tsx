import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { WorkspaceAskPage } from "@/components/wiki/workspace-ask-page";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../scope";

// The members Ask offers are read by the layout on every request: nothing of them is stored.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Ask");
}

/**
 * `/w/<id>/ask` — Workspace Ask's full page (COD-305). Not a wiki Page and
 * nothing stored: the same in-memory conversation the shell's panel holds,
 * at reading width. Its members come from the layout, so the panel and the
 * page always name the same scope.
 */
export default async function WorkspaceAskRoute({ params }: { params: WorkspaceParams }) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  // The layout is naming the missing Workspace.
  if (!entry) return null;
  return <WorkspaceAskPage gap={entry.gap ? <WorkspaceLocationGap gap={entry.gap} /> : null} />;
}
