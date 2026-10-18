import { buildCoverageReport } from "@/lib/wiki/coverage/coverage";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { CoverageDashboard } from "@/components/wiki/coverage-dashboard";

// Coverage is a live computation (ADR-0029): the denominator moves with every
// code commit, so this page is never statically cached.
export const dynamic = "force-dynamic";

export const metadata = { title: "Coverage" };

export default async function CoveragePage() {
  const target = await resolveAppWikiTarget();
  const report = await buildCoverageReport(target);
  return <CoverageDashboard report={report} />;
}
