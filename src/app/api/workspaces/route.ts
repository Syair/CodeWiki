/**
 * `/api/workspaces`: the user's **Workspaces**, the named groups
 * of registered projects. Members travel as source roots, the registry's own
 * key; the store turns each into the canonical identity it keeps, and refuses
 * one that is not registered. A new Workspace names its **Workspace save
 * location** as an exact absolute path, since a browser cannot hand over the
 * path of a folder it picked.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createWorkspace,
  deleteWorkspace,
  listWorkspaces,
  moveWorkspace,
  updateWorkspace,
} from "@/lib/projects/workspaces";
import { handle, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Members = z.array(z.string().min(1));

/** Every Workspace, each read from its save location now; one that cannot be read is its named gap. */
export async function GET() {
  return handle(
    async () => NextResponse.json({ workspaces: await listWorkspaces() }),
    "api/workspaces",
  );
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, z.object({ name: z.string(), members: Members, location: z.string() }));
    return NextResponse.json(await createWorkspace(body));
  });
}

/**
 * Rename, replace the member list, or both; or, alone, `location`: move the
 * Workspace's save location, or move over one from before save locations.
 */
export async function PATCH(req: Request) {
  return handle(async () => {
    const body = await parseBody(
      req,
      z.union([
        z.object({ id: z.string().min(1), location: z.string() }).strict(),
        z.object({ id: z.string().min(1), name: z.string().optional(), members: Members.optional() }).strict(),
      ]),
    );
    if ("location" in body) return NextResponse.json(await moveWorkspace(body.id, body.location));
    const { id, ...change } = body;
    return NextResponse.json(await updateWorkspace(id, change));
  });
}

/** Deletes the group from this machine's list only: no project, wiki, registry record or save location is touched. */
export async function DELETE(req: Request) {
  return handle(async () => {
    const { id } = await parseBody(req, z.object({ id: z.string().min(1) }));
    await deleteWorkspace(id);
    return new Response(null, { status: 204 });
  });
}
