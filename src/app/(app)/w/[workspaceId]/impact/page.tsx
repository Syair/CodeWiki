import { Radar } from "lucide-react";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { impactFormFromParams } from "@/lib/wiki/workspace-impact/request-form";
import { readWorkspaceMapPlace, workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";
import { Link } from "@/components/wiki/project-link";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { WorkspaceImpactView } from "@/components/wiki/workspace-impact-view";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../scope";
import { readImpactMembers } from "./members";

// The members, their links and their Features are read on every request: nothing of them is stored.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Impact");
}

/**
 * `/w/<id>/impact` — the Workspace impact view (COD-309). The inputs come from
 * the URL; the analysis is asked of the same V1 routes an Agent uses, by the
 * browser, and is never stored.
 */
export default async function WorkspaceImpactRoute({
  params,
  searchParams,
}: {
  params: WorkspaceParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  // The layout is naming the missing Workspace.
  if (!entry) return null;
  const query = await searchParams;
  const initial = impactFormFromParams(query);
  const origin = readWorkspaceMapPlace(query);
  return (
    <div
      role="region"
      aria-label="Workspace impact"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-4xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
        {origin.member && origin.feature && (
          <Link href={workspaceMapUrl(entry.id, origin)} className="mb-3 inline-block text-sm underline underline-offset-4">
            Back to selected Feature
          </Link>
        )}
        <h1 className="flex items-center gap-2 text-3xl font-semibold tracking-tight">
          <Radar className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          Impact
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          Which projects and Features a change may affect, and why: the same analysis an Agent gets from{" "}
          <code className="font-mono text-xs">codewiki workspace-impact</code>. Direct changes are listed apart from what
          they may reach in other projects, each with its evidence. It reads code, maps and wikis and changes none of them.
        </p>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          HTTP calls come from code. Approved Connections record relationships a person reviewed.
          A caller depends on a provider, so changing the provider may affect the caller. The reverse is not implied.
        </p>
        <details className="mt-3 max-w-2xl rounded-lg border border-border px-3 py-2 text-xs leading-5" data-impact-limits>
          <summary className="cursor-pointer font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            What this analysis does not read
          </summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
            <li>It follows npm package declarations, HTTP routes and calls the readers recognise, approved Connections and Hand-overs; not runtime routing, generated clients, dependency injection or configuration.</li>
            <li>It does not walk source call or import graphs, inside a project or across them.</li>
            <li>Feature maps and Pages can be incomplete or cite an older revision; their freshness is shown with each step.</li>
            <li>An unscanned or unmatched scope is no finding of absence: an empty result is never a verdict that a change is safe.</li>
          </ul>
        </details>
        {entry.workspace ? (
          <WorkspaceImpactView
            key={entry.id}
            workspace={{ id: entry.id, name: entry.workspace.name }}
            members={await readImpactMembers(entry.workspace)}
            initial={initial}
            origin={origin}
          />
        ) : (
          <WorkspaceLocationGap gap={entry.gap} />
        )}
      </div>
    </div>
  );
}
