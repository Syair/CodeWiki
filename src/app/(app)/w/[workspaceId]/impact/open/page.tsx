import { openCitation, type CitationRequest } from "../../open-citation";
import { workspaceMetadata, type WorkspaceParams } from "../../scope";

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
export default async function WorkspaceImpactLinkRoute(request: CitationRequest) {
  return openCitation("impact", request);
}
