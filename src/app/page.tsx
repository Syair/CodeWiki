import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getWorkspace } from "@/lib/projects/workspaces";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";
import { scopedWikiUrl } from "@/lib/wiki/placement/reader-url";
import { resolveReaderScope } from "@/lib/wiki/workspace/reader-scope";
import { LAST_WORKSPACE_COOKIE, readLastWorkspaceCookie, workspaceUrl } from "@/lib/wiki/workspace/workspace-url";

export const dynamic = "force-dynamic";

/**
 * `/` names no project. A reader who last opened a Workspace lands on that
 * Workspace's Feature map, the view of every member at once, since a Feature
 * and a change often span several of them. Otherwise it opens the default
 * project (the registry's current selection): at its canonical URL when its
 * wiki has a Project id, and in the legacy tree when it has none.
 */
export default async function Home() {
  const lastWorkspace = readLastWorkspaceCookie((await cookies()).get(LAST_WORKSPACE_COOKIE)?.value);
  // Followed only while this machine still lists it: a removed Workspace
  // falls back to the project rather than to a "not found" screen.
  if (lastWorkspace !== null && (await getWorkspace(lastWorkspace)) !== null) {
    redirect(workspaceUrl(lastWorkspace, "map"));
  }
  const scope = await resolveReaderScope(undefined);
  redirect(scopedWikiUrl(scope.kind === "moved" ? scope.projectId : null, PROJECT_HOME_URL));
}
