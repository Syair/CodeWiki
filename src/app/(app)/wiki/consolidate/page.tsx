import { ConsolidateView } from "@/components/wiki/consolidate-view";
import { parseConsolidateMode, type PageSearchParams } from "@/lib/wiki/page/page-url";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

export const dynamic = "force-dynamic";
export const metadata = { title: "Consolidate" };

async function ConsolidatePage({
  params,
  searchParams,
}: {
  params: ReaderParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const query = await searchParams;
  if (!(await servedScope(params, { wikiUrl: "/wiki/consolidate", searchParams: query }))) {
    return null;
  }
  return (
    <div data-scroll-container className="min-h-0 flex-1 overflow-y-auto">
      <ConsolidateView initialMode={parseConsolidateMode(query)} />
    </div>
  );
}

export default pinnedReaderPage(ConsolidatePage);
