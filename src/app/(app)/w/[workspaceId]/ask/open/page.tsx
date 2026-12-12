import { openCitation, type CitationRequest } from "../../open-citation";
import { workspaceMetadata, type WorkspaceParams } from "../../scope";

export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: WorkspaceParams }) {
  return workspaceMetadata(params, "Ask");
}

/**
 * `/w/<id>/ask/open?m=&p=&to=` — a Workspace Ask citation, followed (COD-305).
 * It opens the cited Page's own address only while its Project id opens the
 * checkout of the member that supplied the Page, and says why not otherwise:
 * a shared or rebound Project id would open another checkout. The address
 * carries the checked checkout's token, which the Page reader verifies.
 */
export default async function WorkspaceAskCitationRoute(request: CitationRequest) {
  return openCitation("ask", request);
}
