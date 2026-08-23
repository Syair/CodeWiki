import { systemGit } from "@/lib/git";
import { sweepDrift } from "@/lib/drift";
import { checkPageGraph } from "@/lib/wiki/page-graph";
import { checkAllPagesFormat } from "@/lib/wiki/format-health";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { driftDashboardPages } from "@/lib/wiki/drift-payload";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { DriftDashboard } from "@/components/wiki/drift-dashboard";
import { effectiveWikiLabelBase } from "@/lib/wiki/page-location-server";

export const dynamic = "force-dynamic";

export const metadata = { title: "Drift" };

export default async function DriftPage() {
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  // Three whole-corpus consumers on this page; one read feeds all of them
  // (COD-47) — and, sharing the layout's `cache()`d read, the dashboard adds
  // no directory walk of its own. It also gives the three checks one
  // consistent snapshot instead of three that could interleave with a write.
  const loaded = await loadWikiPagesCached(wikiDir);
  // Cached + request-deduped: a hard load of this page also fires the
  // sidebar's /api/drift?all=1 fetch, and both now share one sweep.
  const [sweep, graph, malformed, headSha] = await Promise.all([
    sweepDrift({ cwd, wikiDir, selection: { kind: "all" }, pages: loaded, cached: true }),
    checkPageGraph(wikiDir),
    checkAllPagesFormat(wikiDir, loaded),
    systemGit.headSha(cwd),
  ]);
  return (
    <DriftDashboard
      // Narrowed to what the dashboard renders: the sweep's hashes and fresh
      // references would otherwise cross the RSC boundary unread.
      pages={driftDashboardPages(sweep.ok ? sweep.pages : [])}
      graph={graph}
      malformed={malformed}
      headSha={headSha}
      wikiLocationBase={effectiveWikiLabelBase(cwd, wikiDir)}
    />
  );
}
