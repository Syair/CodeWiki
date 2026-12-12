import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { AgentSelectionFields } from "@/app/api/preamble";
import type { RunRead } from "@/lib/runs/run-model";
import { cancelDiscoveryRun, readDiscoveryRun, type DiscoverySnapshot } from "@/lib/wiki/relationship-discovery/run";
import { startWorkspaceDiscovery } from "./start";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/relationship-discovery";

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) throw new HttpError(400, "Name the Workspace with ?id=<workspace id>.");
  return id;
}

export async function POST(req: Request) {
  return handle(async () => {
    const id = workspaceId(req);
    const selection = await parseBody(req, z.union([
      z.strictObject({ mode: z.literal("local") }),
      z.strictObject({ mode: z.literal("evaluate"), runId: z.string().min(1), ...AgentSelectionFields }),
      z.strictObject(AgentSelectionFields),
    ]));
    return NextResponse.json(await startWorkspaceDiscovery(id, selection, req.signal), { status: 202 });
  }, CONTEXT);
}

export async function GET(req: Request) {
  return handle(
    async () => NextResponse.json({ run: readDiscoveryRun(workspaceId(req)) } satisfies RunRead<DiscoverySnapshot>),
    CONTEXT,
  );
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const id = workspaceId(req);
    const runId = new URL(req.url).searchParams.get("runId");
    if (!runId) throw new HttpError(400, "Name the specific run with &runId=<run id>.");
    return NextResponse.json({ run: cancelDiscoveryRun(id, runId) } satisfies RunRead<DiscoverySnapshot>);
  }, CONTEXT);
}
