import type { Metadata } from "next";
import { AskPage } from "@/components/wiki/ask-page";
import { listPagesWithFrontmatterCached, loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { workspacesOf } from "@/lib/wiki/workspace/hand-overs";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

export const metadata: Metadata = { title: "Ask" };

// The current project and the Workspaces that hold it are read per request:
// prerendered, the legacy route would offer the Workspaces of build time.
export const dynamic = "force-dynamic";

/** How many starting questions an empty conversation offers. */
const TOPIC_LIMIT = 3;

/** The Areas that hold the most Pages, by title: what this wiki has most to say about. */
async function largestAreas(wikiDir: string): Promise<string[]> {
  const pages = await listPagesWithFrontmatterCached(wikiDir, await loadWikiPagesCached(wikiDir));
  const held = new Map<string, number>();
  for (const { parent } of pages) if (parent) held.set(parent, (held.get(parent) ?? 0) + 1);
  const size = (id: string | null) => (id ? held.get(id) ?? 0 : 0);
  return pages
    .filter((page) => page.role === "area")
    .sort((a, b) => size(b.id) - size(a.id) || a.title.localeCompare(b.title))
    .slice(0, TOPIC_LIMIT)
    .map((page) => page.title);
}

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
  const [{ workspaces }, topics] = await Promise.all([
    workspacesOf(scope.target.cwd),
    largestAreas(scope.target.wikiDir),
  ]);
  return <AskPage topics={topics} workspaces={workspaces.map(({ id, name }) => ({ id, name }))} />;
}

export default pinnedReaderPage(Page);
