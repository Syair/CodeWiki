import { NextResponse, type NextRequest } from "next/server";
import { handle, jsonError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import {
  buildCoverageGraph,
  createCoverageGraphSnapshot,
  getCoverageGraphSnapshot,
} from "@/lib/wiki/coverage/coverage";
import { buildCoverageMapView } from "@/lib/wiki/coverage/coverage-map";

export const dynamic = "force-dynamic";

/**
 * Lazy semantic-zoom boundary for the Coverage Map. The client sends only the
 * aggregate it opened; the response contains one bounded child level, never the
 * repository's entire file topology.
 *
 * It sends the node id and nothing structural: the Parent a node hangs from is
 * derived server-side from that id (COD-176), so a client cannot ask for one
 * Area's community against another Area's file set.
 */
export async function GET(request: NextRequest) {
  return handle(async () => {
    const nodeId = request.nextUrl.searchParams.get("node")?.trim();
    const snapshot = request.nextUrl.searchParams.get("snapshot")?.trim() || null;
    if (!nodeId || nodeId.length > 400) return jsonError("Missing or invalid map node", 400);

    const target = await requireProjectTarget({
      cwd: request.nextUrl.searchParams.get("cwd") ?? undefined,
    });
    let graph = getCoverageGraphSnapshot(snapshot, target);
    let snapshotToken = snapshot;
    if (!graph) {
      // Expired/missing handles recover by taking a fresh exact snapshot. The
      // client receives the replacement token and can continue drilling without
      // an error loop.
      graph = await buildCoverageGraph(target);
      snapshotToken = createCoverageGraphSnapshot(graph, target);
    }
    const view = buildCoverageMapView(graph, nodeId);
    if (!view) return jsonError("Coverage map node not found", 404);
    return NextResponse.json({ ...view, snapshotToken });
  }, "api/coverage-map");
}
