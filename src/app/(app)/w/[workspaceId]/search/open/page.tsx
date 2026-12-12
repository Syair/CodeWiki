import { redirect } from "next/navigation";
import { AskCitationRefused } from "@/components/wiki/ask-citation-refused";
import { workspaceCheckoutRefusal } from "@/lib/wiki/ask/workspace-ask-members";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { MAX_BODY_QUERY_CHARS } from "@/lib/wiki/search/body-search";
import { searchDestination } from "@/lib/wiki/workspace/workspace-search";
import {
  readWorkspaceAskCitation, readWorkspaceSearchQuery, workspaceSearchUrl,
} from "@/lib/wiki/workspace/workspace-url";
import { workspaceEntry, workspaceMetadata, type WorkspaceParams } from "../../scope";

export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Search");
}

/** Re-resolve membership before even opening a project's reader and sidebar. */
export default async function OpenWorkspaceResult({ params, searchParams }: {
  params: WorkspaceParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  if (!entry) return null;
  const fields = await searchParams;
  const query = readWorkspaceSearchQuery(fields).slice(0, MAX_BODY_QUERY_CHARS);
  const citation = readWorkspaceAskCitation(fields);
  if (entry.workspace && citation) {
    const destination = searchDestination(entry.id, citation, query);
    if (destination && !await workspaceCheckoutRefusal(entry.id, citation)) redirect(destination);
  }
  return (
    <AskCitationRefused
      title="This search result could not be opened"
      reason="The member or checkout has changed or could not be verified. Search again to see the current results."
      back={{ href: workspaceSearchUrl(entry.id, query), label: "Search again" }}
    />
  );
}
