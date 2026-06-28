import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { buildPageGraphData } from "@/lib/wiki/page-graph";
import { GraphView } from "@/components/wiki/graph/graph-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Graph" };

export default async function GraphPage({
  searchParams,
}: {
  searchParams: Promise<{ focus?: string }>;
}) {
  const [{ wikiDir }, { focus }] = await Promise.all([
    resolveAppWikiTarget(),
    searchParams,
  ]);
  const data = await buildPageGraphData(wikiDir);

  return (
    <div className="relative min-h-0 flex-1">
      <GraphView data={data} currentSlug={focus ?? null} />
    </div>
  );
}
