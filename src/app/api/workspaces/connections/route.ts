/**
 * /api/workspaces/connections?id=<workspace id> — the **Connection**s of a
 * **Workspace**, kept in `workspace-map.json` at its save location (COD-288).
 *
 * GET reads them with the Externals and the revision of the file they were
 * read from; POST adds one, PATCH replaces one's ends, verb, note and
 * evidence (or, with `reverify`, checks and captures what it holds again,
 * COD-290), and DELETE removes one. An added or edited Connection is checked
 * on the write: a Feature end its member's map does not hold, an External
 * key the file does not hold, and a citation that does not resolve in its
 * member's checkout are each refused by name. The id is CodeWiki's, minted
 * on add and never taken from the request; so are the captures of the
 * evidence. Every write names the revision it was built on and is refused
 * when the file changed since, or cannot be used. Named by workspace id only,
 * so a request cannot point a write at a folder the user did not give a
 * Workspace.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { readWorkspace } from "@/lib/projects/workspaces";
import { ConnectionInputSchema } from "@/lib/wiki/workspace/connection-check";
import {
  changeConnections,
  readWorkspaceMapState,
  type ConnectionChange,
} from "@/lib/wiki/workspace/workspace-map-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/connections";

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (id === "") throw new HttpError(400, "Name the workspace: ?id=<workspace id>");
  return id;
}

const Base = { baseRevision: z.string().min(1) };

async function write(req: Request, change: ConnectionChange, baseRevision: string): Promise<Response> {
  return NextResponse.json(await changeConnections(workspaceId(req), baseRevision, change));
}

export async function GET(req: Request) {
  return handle(async () => {
    const workspace = await readWorkspace(workspaceId(req));
    return NextResponse.json(await readWorkspaceMapState(workspace.location));
  }, CONTEXT);
}

export async function POST(req: Request) {
  return handle(async () => {
    const { baseRevision, connection } = await parseBody(req, z.strictObject({ ...Base, connection: ConnectionInputSchema }));
    return write(req, { op: "add", connection }, baseRevision);
  }, CONTEXT);
}

export async function PATCH(req: Request) {
  return handle(async () => {
    const body = await parseBody(
      req,
      z.union([
        z.strictObject({ ...Base, connectionId: z.string().min(1), connection: ConnectionInputSchema }),
        z.strictObject({ ...Base, connectionId: z.string().min(1), reverify: z.literal(true) }),
      ]),
    );
    const { baseRevision, connectionId } = body;
    return "reverify" in body
      ? write(req, { op: "reverify", connectionId }, baseRevision)
      : write(req, { op: "edit", connectionId, connection: body.connection }, baseRevision);
  }, CONTEXT);
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const { baseRevision, connectionId } = await parseBody(req, z.strictObject({ ...Base, connectionId: z.string().min(1) }));
    return write(req, { op: "remove", connectionId }, baseRevision);
  }, CONTEXT);
}
