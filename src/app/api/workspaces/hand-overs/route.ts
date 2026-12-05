/**
 * /api/workspaces/hand-overs?id=<workspace id> — the move of the cross-member
 * **Hand-over**s the members' own Feature maps still hold into this
 * Workspace's `workspace-map.json` (COD-291).
 *
 * GET reads the plan: what would move, what this Workspace cannot place and
 * why, and the revisions it was read at. It writes nothing. POST confirms the
 * plan a person was shown, by those revisions: refused with nothing written
 * when anything changed since, so what is written is what was shown. The
 * Workspace's file is written first and each member's map after it
 * (`hand-over-move.ts` says why); a member whose map was not written is
 * named in the answer, its Hand-overs read once from both places until the
 * move is run again.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { readWorkspace } from "@/lib/projects/workspaces";
import { moveHandOvers, planHandOverMove } from "@/lib/wiki/workspace/hand-over-move";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/hand-overs";

const Confirm = z.strictObject({
  basis: z.strictObject({ workspace: z.string().min(1), members: z.record(z.string(), z.string().min(1)) }),
});

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (id === "") throw new HttpError(400, "Name the workspace: ?id=<workspace id>");
  return id;
}

export async function GET(req: Request) {
  return handle(async () => NextResponse.json(await planHandOverMove(await readWorkspace(workspaceId(req)))), CONTEXT);
}

export async function POST(req: Request) {
  return handle(async () => {
    const workspace = await readWorkspace(workspaceId(req));
    const { basis } = await parseBody(req, Confirm);
    return NextResponse.json(await moveHandOvers(workspace, basis));
  }, CONTEXT);
}
