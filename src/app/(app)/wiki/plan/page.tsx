import { PlanShell } from "@/components/wiki/plan/PlanShell";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { listPagesWithFrontmatter } from "@/lib/wiki/page/wiki-pages";
import { inspectPlanningQueue } from "@/lib/wiki/planning/planning-ops";
import type { PlanningQueueSummary } from "@/lib/wiki/planning/planning-queue";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Plan pages",
};

type PlanPageProps = {
  searchParams: Promise<{
    scope?: string | string[];
    slug?: string | string[];
  }>;
};

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function PlanPage({ searchParams }: PlanPageProps) {
  const params = await searchParams;
  const scope = first(params.scope);
  const slug = first(params.slug);
  const initialScopedLaunch =
    scope === "coverage"
      ? ({ scope: "coverage" } as const)
      : scope === "area" && slug
        ? ({ scope: "area", slug } as const)
        : scope === "discovery"
          ? ({ scope: "discovery" } as const)
          : null;

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  // The page count and the queue inspection both need only the resolved target,
  // and the inspection is by far the slower of the two (it builds the coverage
  // graph). Counting first meant the expensive half could not begin until the
  // cheap half finished.
  //
  // Starting it unconditionally is safe because `inspectPlanningQueue` makes the
  // same empty-wiki check itself and returns before building anything — so a
  // first run with no pages still does no coverage work.
  const [pages, queue] = await Promise.all([
    listPagesWithFrontmatter(wikiDir),
    inspectPlanningQueue({ cwd, wikiDir }).catch((error: unknown) => {
      console.error("[wiki/plan] failed to inspect Planning queue:", error);
      return null;
    }),
  ]);
  const pageCount = pages.length;
  // An empty wiki has no queue to describe, and IdleView only reads this when
  // there are pages — keep handing it null rather than a zeroed summary.
  const queueSummary: PlanningQueueSummary | null = pageCount > 0 ? queue : null;
  return (
    <PlanShell
      initialScopedLaunch={initialScopedLaunch}
      initialWikiDescriptor={{ pageCount, queueSummary }}
    />
  );
}
