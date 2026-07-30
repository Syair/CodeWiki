import { ConsolidateView } from "@/components/wiki/consolidate-view";

export const dynamic = "force-dynamic";

export default async function ConsolidatePage({
  searchParams,
}: {
  searchParams: Promise<{ refresh?: string }>;
}) {
  const params = await searchParams;
  return (
    <div data-scroll-container className="min-h-0 flex-1 overflow-y-auto">
      <ConsolidateView
        initialMode={params.refresh === "areas" ? "refresh-areas" : "standard"}
      />
    </div>
  );
}
