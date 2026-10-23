import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { buildPageGraphData } from "@/lib/wiki/links/page-graph";
import { packGraphPayload } from "@/lib/wiki/links/graph-payload";
import { GraphView } from "@/components/wiki/graph/graph-view";
import { TYPE_ORDER } from "@/components/wiki/graph/graph-theme";
import {
  parseGraphState,
  searchParamsFrom,
} from "@/components/wiki/graph/graph-url-state";

export const dynamic = "force-dynamic";

export const metadata = { title: "Graph" };

export default async function GraphPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ wikiDir }, params] = await Promise.all([
    resolveAppWikiTarget(),
    searchParams,
  ]);
  const data = packGraphPayload(await buildPageGraphData(wikiDir));
  // The whole view comes out of the URL (AUD-012), and it is parsed *here* rather
  // than in the client component so the server renders the same graph the client
  // hydrates into — reading `window.location` on the client instead is a
  // hydration mismatch on any link that carries filters.
  const initialView = parseGraphState(searchParamsFrom(params), TYPE_ORDER);

  return (
    <div className="relative min-h-0 flex-1">
      {/* The graph is a full-bleed canvas with no visible title, so the route had
          no h1 at all: nothing named the page in the document outline, and a
          screen-reader user landing here was told only "Graph" by the tab title.
          Visually hidden because the canvas is the design. */}
      <h1 className="sr-only">Page graph</h1>
      <GraphView data={data} initialView={initialView} />
    </div>
  );
}
