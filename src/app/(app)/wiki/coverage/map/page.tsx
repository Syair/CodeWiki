import { CoverageMapPreview } from "@/components/wiki/coverage-map/coverage-map-preview";
import { coverageMapLevel } from "@/lib/wiki/coverage/coverage-map";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../../scope";

export const dynamic = "force-dynamic";

export const metadata = { title: "Coverage Map" };

async function CoverageMapPage({ params }: { params: ReaderParams }) {
  const scope = await servedScope(params, { wikiUrl: "/wiki/coverage/map" });
  if (!scope) return null;
  const initialView = await coverageMapLevel(scope.target, null, null);
  return <CoverageMapPreview initialView={initialView} />;
}

export default pinnedReaderPage(CoverageMapPage);
