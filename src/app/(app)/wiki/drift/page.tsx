import { checkPageGraph } from "@/lib/wiki/reader/page-graph";
import { checkAllPagesFormat } from "@/lib/wiki/store/format-health";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { readWikiFreshness } from "@/lib/wiki/freshness/wiki-freshness";
import { DriftDashboard } from "@/components/wiki/drift-dashboard";
import { effectiveWikiLabelBase } from "@/lib/wiki/store/page-location-server";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

export const dynamic = "force-dynamic";

export const metadata = { title: "Drift" };

async function DriftPage({ params }: { params: ReaderParams }) {
  const scope = await servedScope(params, { wikiUrl: "/wiki/drift" });
  if (!scope) return null;
  const { target } = scope;
  const { cwd, wikiDir } = target;
  // Three whole-corpus consumers on this page; one read feeds all of them
  // (COD-47) — and, sharing the layout's `cache()`d read, the dashboard adds
  // no directory walk of its own. It also gives the three checks one
  // consistent snapshot instead of three that could interleave with a write.
  const loaded = await loadWikiPagesCached(wikiDir);
  // Cached + request-deduped: a hard load of this page also fires the
  // sidebar's /api/drift?all=1 fetch, and both share one sweep. The
  // reading is the one `codewiki status` prints, so the strip and the CLI
  // count this wiki the same way.
  const [freshness, graph, malformed] = await Promise.all([
    readWikiFreshness(target, { pages: loaded, cached: true }),
    checkPageGraph(wikiDir),
    checkAllPagesFormat(wikiDir, loaded),
  ]);
  return (
    <DriftDashboard
      pages={freshness.rows}
      graph={graph}
      malformed={malformed}
      headSha={freshness.headSha}
      summary={freshness.summary}
      trunk={freshness.trunk}
      basisFailure={freshness.basisFailure}
      // The header names it too, with or without a basis to carry it.
      identityError={freshness.identityError}
      wikiLocationBase={effectiveWikiLabelBase(cwd, wikiDir)}
    />
  );
}

export default pinnedReaderPage(DriftPage);
