import { cache } from "react";
import { checkPageDrift } from "@/lib/drift/check";
import { notFound, redirect } from "next/navigation";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { featuresLinkingChart, findFeature } from "@/lib/wiki/feature-map/outline";
import { hasStateChartIdFormat, type PageId } from "@/lib/wiki/page/id-format";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import {
  parseCanonicalPageSegment,
  slugPageUrl,
  withSearchParams,
  type PageSearchParams,
} from "@/lib/wiki/page/page-url";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import {
  readChartFocus,
  readReturnContext,
  scopedWikiUrl,
} from "@/lib/wiki/placement/reader-url";
import {
  indexWikiPages,
  resolveStateChart,
  type StateChartResolution,
} from "@/lib/wiki/reader/feature-view";
import { chartEvidence, type ChartEvidence } from "@/lib/wiki/reader/chart-evidence";
import { resolvePageRequest } from "@/lib/wiki/reader/page-route";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { StateChartUnavailable } from "@/components/wiki/state-chart/state-chart-unavailable";
import { StateChartView } from "@/components/wiki/state-chart/state-chart-view";
import { readerScope, pinnedReaderPage, servedScope, type ReaderParams } from "../../../scope";
import { checkedSearchResult } from "../../../search-result";
import { compilePageCached } from "../../compile-cache";
import { readPageCharts } from "../../page-charts";

export const dynamic = "force-dynamic";

type Params = ReaderParams<{ slug: string; chartId: string }>;

/** The chart segment of a State chart URL under its owner Page's URL. */
const chartUrl = (pageUrl: string, chartId: string) =>
  `${pageUrl}/chart/${encodeURIComponent(chartId)}`;

/**
 * The chart a URL names, read out of its owner Page. One read per request,
 * shared by the page and its metadata.
 */
const resolveChart = cache(
  async (wikiDir: string, ownerPageId: PageId, chartId: string): Promise<StateChartResolution> =>
    resolveStateChart(
      indexWikiPages(await loadWikiPagesCached(wikiDir)),
      ownerPageId,
      chartId,
      readPageCharts,
    ),
);

/**
 * The owner Page's Drift, read onto the chart. The Page's own References and
 * the rule that judges them on the Page: no second evidence store, and no
 * Agent. A check that fails costs the chart its marks, never the chart.
 */
async function readChartEvidence(
  target: { cwd: string; wikiDir: string },
  ownerSource: string,
  model: StateChartModel,
): Promise<ChartEvidence | null> {
  try {
    const { frontmatter } = await compilePageCached(ownerSource);
    const placement = await openEvidencePlacement(target);
    return chartEvidence(model, await checkPageDrift(frontmatter, { cwd: target.cwd, placement }));
  } catch (error) {
    console.error(`[state chart ${model.id}] could not read the owner Page's Drift; rendering without marks:`, error);
    return null;
  }
}

/**
 * A State chart at its own URL. The chart is identified by its owner Page's
 * id and its chart id, and is read out of that Page through the Page route's
 * own format check and compile (`page-charts.ts`): there is no second copy
 * of a chart to serve, and nothing a Page writes is evaluated here either.
 */
async function StateChartPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: Promise<PageSearchParams>;
}) {
  const { slug, chartId } = await params;
  const query = await searchParams;
  const scope = await servedScope(params, {
    wikiUrl: chartUrl(slugPageUrl(slug), chartId),
    searchParams: query,
  });
  if (!scope) return null;
  // A chart id is lowercase words joined by hyphens. Anything else names no
  // chart a Page could hold.
  if (!hasStateChartIdFormat(chartId)) notFound();
  const { wikiDir } = scope.target;

  const map = await loadFeatureMap(wikiDir);
  const returnId = readReturnContext(query);
  // The way back is offered only to a Feature the map holds now. A Feature
  // map that cannot be read costs the chart its way back and nothing else.
  const returnTo = map.status === "ok" && returnId ? findFeature(map.map, returnId) : null;

  const owner = await resolvePageRequest(slug, wikiDir);
  const ownerPageId = (owner?.id ?? parseCanonicalPageSegment(slug)?.id ?? null) as PageId | null;
  if (!owner || !ownerPageId) {
    return (
      <StateChartUnavailable
        resolution={{ status: "owner-missing" }}
        chartId={chartId}
        ownerPageId={ownerPageId}
        returnTo={returnTo}
      />
    );
  }
  // The Page's slug is descriptive here as on the Page's own URL.
  if (!owner.isCanonical) {
    redirect(
      scopedWikiUrl(scope.projectId, withSearchParams(chartUrl(owner.canonicalUrl, chartId), query)),
    );
  }

  const resolution = await resolveChart(wikiDir, ownerPageId, chartId);
  if (resolution.status !== "ok") {
    return (
      <StateChartUnavailable
        resolution={resolution}
        chartId={chartId}
        ownerPageId={ownerPageId}
        returnTo={returnTo}
      />
    );
  }

  const evidence = await readChartEvidence(scope.target, owner.page.source, resolution.model);

  return (
    <StateChartView
      model={resolution.model}
      owner={resolution.owner}
      focus={readChartFocus(query)}
      returnTo={returnTo}
      features={map.status === "ok" ? featuresLinkingChart(map.map, ownerPageId, chartId) : []}
      evidence={evidence}
    />
  );
}

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams?: Promise<PageSearchParams> }) {
  if ((await searchParams)?.searchWorkspace !== undefined) return { title: "Workspace search result" };
  const { slug, chartId, projectId } = await params;
  const scope = await readerScope(projectId);
  const ownerPageId = parseCanonicalPageSegment(slug)?.id as PageId | undefined;
  if (scope.kind !== "served" || !ownerPageId || !hasStateChartIdFormat(chartId)) {
    return { title: "State chart" };
  }
  const resolution = await resolveChart(scope.target.wikiDir, ownerPageId, chartId);
  return {
    title: resolution.status === "ok" ? `${resolution.model.task} · State chart` : "State chart",
  };
}

export default pinnedReaderPage(checkedSearchResult(StateChartPage));
