import { NextResponse, type NextRequest } from "next/server";
import { jsonError } from "@/app/api/http";
import {
  buildCoverageGraph,
  createCoverageGraphSnapshot,
  getCoverageGraphSnapshot,
} from "@/lib/wiki/coverage";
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
  const snapshot = request.nextUrl.searchParams.get("snapshot")?.trim() || null;
  if (!nodeId || nodeId.length > 400) return jsonError("Missing or invalid map node", 400);

  const target = await resolveAppWikiTarget();
  let graph = getCoverageGraphSnapshot(snapshot, target);
  let snapshotToken = snapshot;
  if (!graph) {
    // Expired/missing handles recover by taking a fresh exact snapshot. The
    // client receives the replacement token and can continue drilling without
    // an error loop.
    graph = await buildCoverageGraph(target);
    snapshotToken = createCoverageGraphSnapshot(graph, target);
  }
  const view = buildCoverageMapView(graph, nodeId, parentId);
  if (!view) return jsonError("Coverage map node not found", 404);
  return NextResponse.json({ ...view, snapshotToken });
}
