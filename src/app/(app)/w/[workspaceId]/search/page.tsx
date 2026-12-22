import { Suspense } from "react";
import { readPageCharts } from "@/app/(app)/wiki/[slug]/page-charts";
import { FolderGit2 } from "lucide-react";
import { resolveWorkspaceMembers, workspaceLabel, type Workspace } from "@/lib/projects/workspaces";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { MAX_BODY_QUERY_CHARS } from "@/lib/wiki/search/body-search";
import { searchWorkspace } from "@/lib/wiki/workspace/workspace-search";
import { readWorkspaceSearchQuery } from "@/lib/wiki/workspace/workspace-url";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { SearchResults, WorkspaceSearchForm } from "@/components/wiki/workspace-search-view";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../scope";

// Every member's wiki is searched on every request: nothing of it is stored.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Search");
}

/** The answer to one query, read for the Workspace this request names and no other. */
async function Results({ workspace, query }: { workspace: Workspace; query: string }) {
  const answer = await searchWorkspace(await resolveWorkspaceMembers(workspace), query, {
    workspaceId: workspace.id, readCharts: readPageCharts,
  });
  return <SearchResults workspaceId={workspace.id} query={query} members={answer.members} />;
}

export default async function WorkspaceSearchPage({
  params,
  searchParams,
}: {
  params: WorkspaceParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  if (!entry) return null;
  const query = readWorkspaceSearchQuery(await searchParams).slice(0, MAX_BODY_QUERY_CHARS);
  const name = workspaceLabel(entry);
  return (
    <div
      role="region"
      aria-label="Workspace search"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-4xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
        <div className="mb-2 flex items-center gap-2">
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {name} · this machine only
          </span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">Search</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          Search Page titles and text, capabilities, Features and State charts in each project.
          Up to five hits per type and project. Map results are navigation links and do not supply Page evidence to Ask.
        </p>
        {entry.workspace ? (
          <>
            <WorkspaceSearchForm workspace={{ id: entry.id, name }} query={query} idPrefix="workspace-search" />
            {query !== "" && (
              // Keyed by the query: a new one shows that it is searching, never the last answer.
              <Suspense
                key={query}
                fallback={
                  <p role="status" className="mt-4 text-xs text-muted-foreground">
                    Searching every member&rsquo;s wiki…
                  </p>
                }
              >
                <Results workspace={entry.workspace} query={query} />
              </Suspense>
            )}
          </>
        ) : (
          <WorkspaceLocationGap gap={entry.gap} />
        )}
      </div>
    </div>
  );
}
