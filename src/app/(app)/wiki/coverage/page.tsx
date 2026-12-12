import { buildCoverageReport } from "@/lib/wiki/coverage/coverage";
import { CoverageDashboard } from "@/components/wiki/coverage-dashboard";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

// Coverage is a live computation: the denominator moves with every
// code commit, so this page is never statically cached.
export const dynamic = "force-dynamic";

export const metadata = { title: "Coverage" };

async function CoveragePage({ params }: { params: ReaderParams }) {
  const scope = await servedScope(params, { wikiUrl: "/wiki/coverage" });
  if (!scope) return null;
  const report = await buildCoverageReport(scope.target);
  return <CoverageDashboard report={report} />;
}

export default pinnedReaderPage(CoveragePage);
