import { ConsolidateView } from "@/components/wiki/consolidate-view";

export const dynamic = "force-dynamic";

export default function ConsolidatePage() {
  return (
    <div data-scroll-container className="min-h-0 flex-1 overflow-y-auto">
      <ConsolidateView />
    </div>
  );
}
