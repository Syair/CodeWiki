import type { ReactNode } from "react";
import { AskCitationRefused } from "@/components/wiki/ask-citation-refused";
import { workspaceCheckoutRefusal } from "@/lib/wiki/ask/workspace-ask-members";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { ASK_CHECKOUT_PARAM, readCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { readWorkspaceSearchQuery, workspaceSearchUrl } from "@/lib/wiki/workspace/workspace-url";
import { readerScope, type ReaderParams } from "./scope";

/** The redirect and the actual read are separate requests. A saved result
 * URL needs the same check as a fresh click, including for a State chart. */
export function checkedSearchResult<P extends { params: ReaderParams; searchParams: Promise<PageSearchParams> }>(
  render: (props: P) => Promise<ReactNode>,
) {
  return async function SearchResult(props: P) {
    const query = await props.searchParams;
    const workspace = query?.searchWorkspace;
    if (workspace === undefined) return render(props);
    const scope = await readerScope((await props.params).projectId);
    const token = query[ASK_CHECKOUT_PARAM];
    const memberId = query.searchMember;
    const back = {
      href: typeof workspace === "string" ? workspaceSearchUrl(workspace, readWorkspaceSearchQuery(query)) : "/workspaces",
      label: "Back to search results",
    };
    const refused = <AskCitationRefused title="This search result could not be opened"
      reason="The member or checkout changed. Search again to see the current results." back={back} />;
    if (scope.kind !== "served" || !scope.projectId || typeof workspace !== "string" ||
      typeof token !== "string" || !token || typeof memberId !== "string") return refused;
    const { projectId, target } = scope;
    const matches = async () => await readCheckoutToken(projectId, target) === token;
    if (!await matches()) return refused;
    const result = await render(props);
    if (await workspaceCheckoutRefusal(workspace, { projectId, memberId, checkout: token }) || !await matches()) {
      return refused;
    }
    return (
      <>
        <div className="shrink-0 border-b px-4 py-2 text-xs">
          <a href={back.href} className="font-medium underline">{back.label}</a>
        </div>
        {result}
      </>
    );
  };
}
