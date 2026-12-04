/**
 * /api/workspaces/externals?id=<workspace id> — the **External**s of a
 * **Workspace**, kept in `workspace-map.json` at its save location (COD-287).
 *
 * GET reads them and the Connections, with the revision of the file they
 * were read from; POST adds one, PATCH edits one's kind, name and note, and
 * DELETE removes one with every Connection to and from it. Every write names the revision it was built on and is refused when the
 * file changed since, or cannot be used: nothing is merged and a file this
 * build cannot read is never overwritten. Named by workspace id only, so a
 * request cannot point a write at a folder the user did not give a Workspace.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { readWorkspace } from "@/lib/projects/workspaces";
import { changeExternals, readWorkspaceMapState, type ExternalChange } from "@/lib/wiki/workspace/workspace-map-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/externals";

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (id === "") throw new HttpError(400, "Name the workspace: ?id=<workspace id>");
  return id;
}

/** The fields a person types; the store holds them to the file's rules and says which one is wrong. */
const Fields = { kind: z.string(), name: z.string(), note: z.string().optional() };
const Base = { baseRevision: z.string().min(1) };

async function write(req: Request, change: ExternalChange, baseRevision: string): Promise<Response> {
  return NextResponse.json(await changeExternals(workspaceId(req), baseRevision, change));
}

export async function GET(req: Request) {
  return handle(async () => {
    const workspace = await readWorkspace(workspaceId(req));
    return NextResponse.json(await readWorkspaceMapState(workspace.location));
  }, CONTEXT);
}

export async function POST(req: Request) {
  return handle(async () => {
    const { baseRevision, ...external } = await parseBody(req, z.object({ ...Base, key: z.string(), ...Fields }).strict());
    return write(req, { op: "add", external }, baseRevision);
  }, CONTEXT);
}

export async function PATCH(req: Request) {
  return handle(async () => {
    const { baseRevision, ...edit } = await parseBody(req, z.object({ ...Base, key: z.string(), ...Fields }).strict());
    return write(req, { op: "edit", ...edit }, baseRevision);
  }, CONTEXT);
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const { baseRevision, key } = await parseBody(req, z.object({ ...Base, key: z.string() }).strict());
    return write(req, { op: "remove", key }, baseRevision);
  }, CONTEXT);
}
