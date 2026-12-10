import { redirect } from "next/navigation";
import { resolveWorkspaceAskCitation } from "@/lib/wiki/ask/workspace-ask-members";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readWorkspaceAskCitation, workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import { AskCitationRefused } from "@/components/wiki/ask-citation-refused";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../../scope";

// Read on every request: a citation opens where its Project id leads at the moment it is followed.
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Impact");
}

/**
 * `/w/<id>/impact/open?m=&p=&to=&c=` — a Workspace impact target, followed (COD-309),
 * through the same exact-checkout check as an Ask citation (COD-305).
 * It opens the cited Page's own address only while its Project id opens the
 * checkout of the member that supplied the Page, and says why not otherwise:
 * a shared or rebound Project id would open another checkout. The address
 * carries the checked checkout's token, which the Page reader verifies.
 */
export default async function WorkspaceImpactLinkRoute({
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
        : await resolveWorkspaceAskCitation(entry.workspace.id, citation);
  if (resolved.kind === "open") redirect(resolved.url);
  return (
    <AskCitationRefused
      title="This linked Feature or Page is not opened"
      reason={resolved.reason}
      back={{ href: workspaceUrl(entry.id, "impact"), label: "Back to Impact" }}
    />
  );
}
