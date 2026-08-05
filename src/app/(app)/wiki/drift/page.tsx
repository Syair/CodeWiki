import { systemGit } from "@/lib/git";
import { checkAllPagesDetailedCached } from "@/lib/drift";
import { checkPageGraph } from "@/lib/wiki/page-graph";
import { checkAllPagesFormat } from "@/lib/wiki/format-health";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { DriftDashboard } from "@/components/wiki/drift-dashboard";

export const dynamic = "force-dynamic";

export const metadata = { title: "Drift" };

export default async function DriftPage() {
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  // Cached + request-deduped: a hard load of this page also fires the
  // sidebar's /api/drift?all=1 fetch, and both now share one sweep.
  const [pages, graph, malformed, headSha] = await Promise.all([
    checkAllPagesDetailedCached(cwd, wikiDir),
    checkPageGraph(wikiDir),
    checkAllPagesFormat(wikiDir),
    systemGit.headSha(cwd),
  ]);
  return (
    <DriftDashboard
      pages={pages}
      graph={graph}
      malformed={malformed}
      headSha={headSha}
    />
  );
}
