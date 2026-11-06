import { ConsolidateView } from "@/components/wiki/consolidate-view";
import { parseConsolidateMode, type PageSearchParams } from "@/lib/wiki/page/page-url";

export const dynamic = "force-dynamic";

export default async function ConsolidatePage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const params = await searchParams;
  return (
    <div data-scroll-container className="min-h-0 flex-1 overflow-y-auto">
      <ConsolidateView initialMode={parseConsolidateMode(params)} />
    </div>
  );
}
