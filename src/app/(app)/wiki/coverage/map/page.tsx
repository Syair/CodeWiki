import { CoverageMapPreview } from "@/components/wiki/coverage-map/coverage-map-preview";
import { coverageMapLevel } from "@/lib/wiki/coverage/coverage-map";
import { resolveAppWikiTarget } from "@/lib/wiki/store/target";

export const dynamic = "force-dynamic";

export const metadata = { title: "Coverage Map" };

export default async function CoverageMapPage() {
  const initialView = await coverageMapLevel(await resolveAppWikiTarget(), null, null);
  return <CoverageMapPreview initialView={initialView} />;
}
