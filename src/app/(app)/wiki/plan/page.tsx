import { PlanShell } from "@/components/wiki/plan/PlanShell";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { listPagesWithFrontmatter } from "@/lib/wiki/store/wiki-pages";
import { inspectPlanningQueue } from "@/lib/wiki/planning/planning-ops";
import { describeFeaturePlan } from "@/lib/wiki/planning/feature-plan";
import type { PlanningQueueSummary } from "@/lib/wiki/planning/planning-queue";
import { parsePlanScope } from "@/lib/wiki/page/page-url";
import { PLANNING_BATCH_PRESETS } from "@/lib/wiki/planning/planning-contract";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Plan pages",
};

type PlanPageProps = {
  params: ReaderParams;
  searchParams: Promise<{
    scope?: string | string[];
    slug?: string | string[];
    budget?: string;
    featureId?: string;
  }>;
};

async function PlanPage({ params, searchParams }: PlanPageProps) {
  const query = await searchParams;
  const scope = await servedScope(params, { wikiUrl: "/wiki/plan", searchParams: query });
  if (!scope) return null;
  const initialScopedLaunch = parsePlanScope(query);
  const initialBudget = PLANNING_BATCH_PRESETS.find(value => String(value) === query.budget);

  const { cwd, wikiDir } = scope.target;
  // The page count and the queue inspection both need only the resolved target,
  // and the inspection is by far the slower of the two (it builds the coverage
  // graph), so it must not wait for the count to finish.
  //
  // Starting it unconditionally is safe because `inspectPlanningQueue` makes the
  // same empty-wiki check itself and returns before building anything — so a
  // first run with no pages still does no coverage work.
  const [pages, featureMap, queue, featurePlan] = await Promise.all([
    listPagesWithFrontmatter(wikiDir),
    loadFeatureMap(wikiDir),
    query.scope === "feature" ? null : inspectPlanningQueue({ cwd, wikiDir }).catch((error: unknown) => {
      console.error("[wiki/plan] failed to inspect Planning queue:", error);
      return null;
    }),
    query.scope === "feature"
      ? typeof query.featureId === "string" ? describeFeaturePlan(wikiDir, query.featureId) : null
      : undefined,
  ]);
  const pageCount = pages.length;
  // An empty wiki has no queue to describe, and IdleView only reads this when
  // there are pages — keep handing it null rather than a zeroed summary.
  const queueSummary: PlanningQueueSummary | null = pageCount > 0 ? queue : null;
  return (
    <PlanShell
      key={JSON.stringify([initialScopedLaunch, initialBudget, query.featureId])}
      featurePlan={featurePlan}
      initialBudget={initialBudget}
      initialScopedLaunch={initialScopedLaunch}
      // A map that is there and cannot be read is not "no map": the panel
      // must not offer to generate over it, and the run would refuse anyway.
      initialWikiDescriptor={{ pageCount, queueSummary, featureMap: featureMap.status }}
    />
  );
}

export default pinnedReaderPage(PlanPage);
