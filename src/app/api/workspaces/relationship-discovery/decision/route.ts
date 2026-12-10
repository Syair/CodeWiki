import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { discardDiscoveryRun } from "@/lib/wiki/relationship-discovery/run";

export const runtime = "nodejs";

export async function POST(req: Request) {
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) throw new HttpError(400, "Name the Workspace with ?id=<workspace id>.");
    const { runId } = await parseBody(req, z.strictObject({ action: z.literal("discard"), runId: z.string().min(1) }));
    discardDiscoveryRun(id, runId);
    return NextResponse.json({ discarded: true });
  }, "api/workspaces/relationship-discovery/decision");
}
