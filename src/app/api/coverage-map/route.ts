import { NextResponse, type NextRequest } from "next/server";
import { jsonError } from "@/app/api/http";
import { buildCoverageGraph } from "@/lib/wiki/coverage";
import { buildCoverageMapView } from "@/lib/wiki/coverage-map";
import { resolveAppWikiTarget } from "@/lib/wiki/target";

export const dynamic = "force-dynamic";

/**
 * Lazy semantic-zoom boundary for the Coverage Map. The client sends only the
 * aggregate it opened; the response contains one bounded child level, never the
 * repository's entire file topology.
 */
export async function GET(request: NextRequest) {
  const nodeId = request.nextUrl.searchParams.get("node")?.trim();
  const parentId = request.nextUrl.searchParams.get("parent")?.trim() || null;
  if (!nodeId || nodeId.length > 400) return jsonError("Missing or invalid map node", 400);

  const target = await resolveAppWikiTarget();
  const graph = await buildCoverageGraph(target);
  const view = buildCoverageMapView(graph, nodeId, parentId);
  if (!view) return jsonError("Coverage map node not found", 404);
  return NextResponse.json(view);
}
