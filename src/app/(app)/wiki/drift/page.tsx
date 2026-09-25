import { sweepDrift } from "@/lib/drift";
import { checkPageGraph } from "@/lib/wiki/page-graph";
import { checkAllPagesFormat } from "@/lib/wiki/format-health";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { driftDashboardPages } from "@/lib/wiki/drift-payload";
import { summarizeWikiFreshness } from "@/lib/wiki/freshness-summary";
import { freshnessAnchor, type PageLag } from "@/lib/wiki/lag";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/evidence-placement";
import { measureWikiLag, readTrunkBasis } from "@/lib/wiki/lag-trunk";
import { resolveFreshnessThresholds } from "@/lib/wiki/policy";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { DriftDashboard } from "@/components/wiki/drift-dashboard";
import { effectiveWikiLabelBase } from "@/lib/wiki/page-location-server";

export const dynamic = "force-dynamic";

export const metadata = { title: "Drift" };

export default async function DriftPage() {
  const target = await resolveAppWikiTarget();
  const { cwd, wikiDir } = target;
  // Three whole-corpus consumers on this page; one read feeds all of them
  // (COD-47) — and, sharing the layout's `cache()`d read, the dashboard adds
  // no directory walk of its own. It also gives the three checks one
  // consistent snapshot instead of three that could interleave with a write.
  const loaded = await loadWikiPagesCached(wikiDir);
  // Cached + request-deduped: a hard load of this page also fires the
  // sidebar's /api/drift?all=1 fetch, and both now share one sweep.
  const [sweep, graph, malformed, thresholds] = await Promise.all([
    sweepDrift({ target, selection: { kind: "all" }, pages: loaded, cached: true }),
    checkPageGraph(wikiDir),
    checkAllPagesFormat(wikiDir, loaded),
    resolveFreshnessThresholds(wikiDir),
  ]);
  const rows = sweep.ok ? sweep.pages : [];
  // The one Evidence placement the sweep opened (ADR-0059). HEAD, Lag and the
  // basis label all read its facts, so the rows, the cache key they were
  // served under, the Lag figures and the header name one set of refs, even
  // when a commit or fetch lands mid-request. With no sweep there is no
  // placement, and so no Trunk order and no HEAD to name.
  const placement = sweep.ok ? sweep.placement : null;
  const headSha = placement?.facts.head?.slice(0, LABEL_SHA_LENGTH) ?? null;
  // One git pass for the whole wiki, never one per row (ADR-0041). Lag is
  // computed here rather than inside the sweep because it is a different
  // question from Drift and a different source: committed trunk history, not
  // current file content. The order comes back with it so the summary names
  // the exact tip these numbers were counted at.
  const { order, lag, failure } = placement
    ? await measureWikiLag({
        placement,
        pages: rows.map((page) => ({
          key: page.slug,
          anchor: freshnessAnchor(page),
          files: page.refs.map((ref) => ref.ref.path),
        })),
      })
    : { order: null, lag: new Map<string, PageLag>(), failure: null };
  // The basis those numbers were counted on, with the clone's Tracking ref as
  // its last fetch left it — read, never fetched (ADR-0040).
  const trunk = placement ? await readTrunkBasis(placement, order) : null;
  // Narrowed to what the dashboard renders: the sweep's hashes and fresh
  // references would otherwise cross the RSC boundary unread. The summary is
  // derived from these same rows, so the strip and the list cannot disagree.
  const pages = driftDashboardPages(rows, { lag, thresholds });
  const summary = summarizeWikiFreshness(pages, { tipAt: trunk?.tipAt ?? null });
  return (
    <DriftDashboard
      pages={pages}
      graph={graph}
      malformed={malformed}
      headSha={headSha}
      summary={summary}
      trunk={trunk}
      // Without a basis, why not, in Lag's own words: the strip then names
      // the cause (a stale CODEWIKI_TRUNK_REMOTE, an old git, a treeless
      // clone) rather than only that no Trunk history could be read. A clone
      // of another repository says that first, whatever else failed.
      basisFailure={
        trunk ? null : (placement?.facts.identityError ?? failure?.reason ?? null)
      }
      // The header names it too, with or without a basis to carry it.
      identityError={placement?.facts.identityError ?? null}
      wikiLocationBase={effectiveWikiLabelBase(cwd, wikiDir)}
    />
  );
}
