import { NextResponse, type NextRequest } from "next/server";
import { handle, jsonError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { coverageMapLevel } from "@/lib/wiki/coverage/coverage-map";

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

    const view = await coverageMapLevel(await requireProjectTarget(request), nodeId, snapshot);
    if (!view) return jsonError("Coverage map node not found", 404);
    return NextResponse.json(view);
  }, "api/coverage-map");
}
