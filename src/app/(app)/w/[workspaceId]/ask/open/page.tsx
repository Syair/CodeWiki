import { redirect } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { resolveWorkspaceAskCitation } from "@/lib/wiki/ask/workspace-ask-members";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readWorkspaceAskCitation, workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../../scope";

// Read on every request: a citation opens where its Project id leads at the moment it is followed.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Ask");
}

/**
 * `/w/<id>/ask/open?m=&p=&to=` — a Workspace Ask citation, followed (COD-305).
 * It opens the cited Page's own address only while its Project id opens the
 * checkout of the member that supplied the Page, and says why not otherwise:
 * a shared or rebound Project id would open another checkout.
 */
export default async function WorkspaceAskCitationRoute({
  params,
  searchParams,
}: {
  params: WorkspaceParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  // The layout is naming the missing Workspace.
  if (!entry) return null;
  const citation = readWorkspaceAskCitation(await searchParams);
  const resolved =
    !entry.workspace
      ? { kind: "refused" as const, reason: "This Workspace's save location cannot be read, so its projects are not known." }
      : !citation
        ? { kind: "refused" as const, reason: "This link names no cited Page." }
        : await resolveWorkspaceAskCitation(entry.workspace, citation);
  if (resolved.kind === "open") redirect(resolved.url);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <section
        aria-labelledby="workspace-ask-citation-title"
        data-ask-citation-refused
        className="mx-auto max-w-2xl px-4 pb-24 pt-12 sm:px-8"
      >
        <h1 id="workspace-ask-citation-title" className="flex items-center gap-2 text-xl font-semibold">
          <TriangleAlert className="size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          This cited Page is not opened
        </h1>
        <p className="mt-3 text-sm leading-relaxed [overflow-wrap:anywhere]">{resolved.reason}</p>
        <p className="mt-6">
          <a
            href={workspaceUrl(entry.id, "ask")}
            className="text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            Back to Ask
          </a>
        </p>
      </section>
    </div>
  );
}
