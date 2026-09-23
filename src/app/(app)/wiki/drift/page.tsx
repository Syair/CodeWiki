import { systemGit } from "@/lib/git";
import { sweepDrift } from "@/lib/drift";
import { checkPageGraph } from "@/lib/wiki/page-graph";
import { checkAllPagesFormat } from "@/lib/wiki/format-health";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { driftDashboardPages } from "@/lib/wiki/drift-payload";
import { summarizeWikiFreshness, type TrunkTip } from "@/lib/wiki/freshness-summary";
import { freshnessAnchor } from "@/lib/wiki/lag";
import { measureWikiLag } from "@/lib/wiki/lag-trunk";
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
  const [sweep, graph, malformed, headSha, thresholds] = await Promise.all([
    sweepDrift({ target, selection: { kind: "all" }, pages: loaded, cached: true }),
    checkPageGraph(wikiDir),
    checkAllPagesFormat(wikiDir, loaded),
    systemGit.headSha(cwd),
    resolveFreshnessThresholds(wikiDir),
  ]);
  const rows = sweep.ok ? sweep.pages : [];
  // One git pass for the whole wiki, never one per row (ADR-0041). Lag is
  // computed here rather than inside the sweep because it is a different
  // question from Drift and a different source: committed trunk history, not
  // current file content. The order comes back with it so the summary names
  // the exact tip these numbers were counted at.
  const { order, lag } = await measureWikiLag({
    cwd,
    wikiDir,
    pages: rows.map((page) => ({
      key: page.slug,
      anchor: freshnessAnchor(page),
      files: page.refs.map((ref) => ref.ref.path),
    })),
  });
  const tipCommit = order?.commits[0];
  const trunk: TrunkTip | null =
    order && tipCommit
      ? {
          trunk: order.trunk,
          tip: order.tip,
          tipAt: tipCommit.committedAt,
          // Read, never fetched (ADR-0040): the tracking ref as the last
          // `git fetch` left it, to explain why another clone's Lag differs,
          // never to count against. The local side is pinned to the tip the
          // Lag walk read, so a commit landing mid-render cannot make this
          // sentence describe a different commit from the one the strip names.
          origin: await systemGit.compareWithOrigin(cwd, order.trunk, {
            localSha: order.tip,
          }),
        }
      : null;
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
      wikiLocationBase={effectiveWikiLabelBase(cwd, wikiDir)}
    />
  );
}
