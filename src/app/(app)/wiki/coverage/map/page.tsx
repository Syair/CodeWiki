import { CoverageMapPreview } from "@/components/wiki/coverage-map/coverage-map-preview";
import { buildCoverageGraph } from "@/lib/wiki/coverage";
import { buildCoverageMapOverview } from "@/lib/wiki/coverage-map";
import { resolveAppWikiTarget } from "@/lib/wiki/target";

export const dynamic = "force-dynamic";

export const metadata = { title: "Coverage Map" };

export default async function CoverageMapPage() {
  const target = await resolveAppWikiTarget();
  const graph = await buildCoverageGraph(target);
  const overview = buildCoverageMapOverview(graph);
  return <CoverageMapPreview initialView={overview} />;
}
