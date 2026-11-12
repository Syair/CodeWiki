/**
 * `/api/workspaces`: the user's **Workspaces** (ADR-0071), the named groups
 * of registered projects kept beside the registry. Members travel as source
 * roots, the registry's own key; the store turns each into the canonical
 * identity it keeps, and refuses one that is not registered.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createWorkspace,
  deleteWorkspace,
  listWorkspaces,
  updateWorkspace,
} from "@/lib/projects/workspaces";
import { handle, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Members = z.array(z.string().min(1));

export async function GET() {
  return handle(
    async () => NextResponse.json({ workspaces: await listWorkspaces() }),
    "api/workspaces",
  );
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, z.object({ name: z.string(), members: Members }));
    return NextResponse.json(await createWorkspace(body));
  });
}

/** Rename, replace the member list, or both. */
export async function PATCH(req: Request) {
  return handle(async () => {
    const { id, ...change } = await parseBody(
      req,
      z.object({ id: z.string().min(1), name: z.string().optional(), members: Members.optional() }),
    );
    return NextResponse.json(await updateWorkspace(id, change));
  });
}

/** Deletes the group only: no project, wiki or registry record is touched. */
export async function DELETE(req: Request) {
  return handle(async () => {
    const { id } = await parseBody(req, z.object({ id: z.string().min(1) }));
    await deleteWorkspace(id);
    return new Response(null, { status: 204 });
  });
}
