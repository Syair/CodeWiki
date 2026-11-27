/**
 * What each proposed merge does to State charts, for the Consolidation
 * review: the charts the dissolved Page holds, which the merge moves into the
 * kept Page, and the Features that link each one; or why the merge cannot
 * move them, in which case applying it would be refused.
 *
 * Judged by the same carry the apply runs (`carryStateCharts`) over the Pages
 * on disk now, so the review never promises a move the apply refuses.
 */

import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { loadPageDocs } from "@/lib/wiki/store/wiki-pages";
import type { EnrichedMerge, EnrichedProposal } from "./consolidate";
import { carryStateCharts } from "./consolidate-apply";

/** `proposal` with each merge's State charts, where its dissolved Page holds any. */
export async function withMergeStateCharts(
  wikiDir: string,
  proposal: EnrichedProposal,
): Promise<EnrichedProposal> {
  if (proposal.merges.length === 0) return proposal;
  const docs = await loadPageDocs(wikiDir);
  const holding = (merge: EnrichedMerge) =>
    docs.find((doc) => doc.id === merge.dissolve.id)?.source?.includes("StateChart") ?? false;
  if (!proposal.merges.some(holding)) return proposal;

  const load = await loadFeatureMap(wikiDir);
  const linkedBy = (pageId: string, chartId: string): string[] =>
    load.status !== "ok"
      ? []
      : load.map.features
          .filter(
            (feature) =>
              feature.stateCharts.applicability === "applicable" &&
              feature.stateCharts.links.some(
                (link) => link.state === "linked" && link.ownerPageId === pageId && link.chartId === chartId,
              ),
          )
          .map((feature) => feature.name);

  const merges = await Promise.all(
    proposal.merges.map(async (merge): Promise<EnrichedMerge> => {
      const keep = docs.find((doc) => doc.id === merge.keep.id);
      const dissolve = docs.find((doc) => doc.id === merge.dissolve.id);
      if (!keep || !dissolve || !holding(merge)) return merge;
      try {
        const carried = await carryStateCharts(keep, dissolve);
        if (!carried) return merge;
        const charts = carried.charts.map((chart) => ({
          chartId: chart.id,
          task: chart.task,
          linkedBy: linkedBy(merge.dissolve.id, chart.id),
        }));
        return { ...merge, stateCharts: { charts, blocked: null } };
      } catch (error) {
        // The apply's refusal, less what only an apply can say.
        const blocked = (error instanceof Error ? error.message : String(error)).replace(/\s*Nothing was written\.$/, "");
        return { ...merge, stateCharts: { charts: [], blocked } };
      }
    }),
  );
  return { ...proposal, merges };
}
