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
      {/* The graph is a full-bleed canvas with no visible title, so the route had
          no h1 at all: nothing named the page in the document outline, and a
          screen-reader user landing here was told only "Graph" by the tab title.
          Visually hidden because the canvas is the design. */}
      <h1 className="sr-only">Page graph</h1>
      <GraphView data={data} currentSlug={focus ?? null} />
    </div>
  );
}
