import type { Metadata } from "next";
import { AskPage } from "@/components/wiki/ask-page";
import { workspacesOf } from "@/lib/wiki/workspace/hand-overs";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

export const metadata: Metadata = { title: "Ask" };

// The current project and the Workspaces that hold it are read per request:
// prerendered, the legacy route would offer the Workspaces of build time.
export const dynamic = "force-dynamic";

/**
 * `/wiki/ask` — the full-page mode of the **Ask** overlay. Not a
 * wiki Page: no id, no references, nothing stored — the same ephemeral
 * conversation the overlay holds, at reading width. The slug is reserved in
 * `static-routes.ts` so no generated page can shadow this route.
 */
async function Page({ params }: { params: ReaderParams }) {
  const scope = await servedScope(params, { wikiUrl: "/wiki/ask" });
  if (!scope) return null;
  // Offered, never chosen: Project Ask stays this project's until the reader picks a Workspace.
  const { workspaces } = await workspacesOf(scope.target.cwd);
  return <AskPage workspaces={workspaces.map(({ id, name }) => ({ id, name }))} />;
}

export default pinnedReaderPage(Page);
