/**
 * GET /api/workspaces/search?id=…&q=… — **Workspace search**.
 *
 * The one read route that names its targets off the wire, and it names them
 * by workspace id only: the members are whatever the user put in that
 * workspace, each resolved through the registry, so a request can never point
 * the search at a directory the user did not register. Read-only for every
 * member: a missing wiki is that member's gap, never something to create.
 */

import { NextResponse } from "next/server";
import { readPageCharts } from "@/app/(app)/wiki/[slug]/page-charts";
import { handle } from "@/app/api/http-errors";
import { readWorkspace, resolveWorkspaceMembers } from "@/lib/projects/workspaces";
import { MAX_BODY_QUERY_CHARS } from "@/lib/wiki/search/body-search";
import {
  searchWorkspace,
  type WorkspaceSearchAnswer,
} from "@/lib/wiki/workspace/workspace-search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const id = url.searchParams.get("id") ?? "";
    const query = (url.searchParams.get("q") ?? "").slice(0, MAX_BODY_QUERY_CHARS);
    // Not found is a 404, and a save location that cannot be read a 409 naming its gap.
    const workspace = await readWorkspace(id);
    const members = await resolveWorkspaceMembers(workspace);
    return NextResponse.json(
      (await searchWorkspace(members, query, { workspaceId: id, readCharts: readPageCharts })) satisfies WorkspaceSearchAnswer,
    );
  }, "api/workspaces/search");
}
