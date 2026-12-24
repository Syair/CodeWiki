import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { AgentSelectionFields } from "@/app/api/preamble";
import { readSelectedRun, requireRunId } from "@/app/api/run-route";
import { agentResolutionOutcome, resolveAgent } from "@/lib/agents/resolve";
import { OperationError } from "@/lib/outcome";
import { getWorkspace } from "@/lib/projects/workspaces";
import type { RunRead } from "@/lib/runs/run-model";
import { cancelLinkingRun, readLinkingRun, startLinkingRun, type LinkingSnapshot } from "@/lib/wiki/relationship-discovery/linking-run";
import { publicText } from "@/lib/wiki/relationship-discovery/proposal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/linking";

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) throw new HttpError(400, "Name the Workspace with ?id=<workspace id>.");
  return id;
}

/** Start Workspace linking with the chosen Agent. The run writes only unverified entries, for review. */
export async function POST(req: Request) {
  return handle(async () => {
    const id = workspaceId(req);
    const { agentId, model, effort } = await parseBody(req, z.strictObject(AgentSelectionFields));
    const entry = await getWorkspace(id);
    if (!entry) throw new OperationError("not-found", "This Workspace is not on this machine.");
    if (!entry.workspace) throw new OperationError("conflict", "This Workspace's save location cannot be read.");
    if (readLinkingRun(id)?.phase === "running") {
      throw new OperationError("busy", "A Workspace linking run is already working on this Workspace.");
    }
    const resolved = await resolveAgent({ agentId, model, effort, policy: { capacityKey: `workspace-linking:${id}` } });
    if (!resolved.ok) throw new OperationError(agentResolutionOutcome(resolved.reason), publicText(resolved.message, 360));
    req.signal.throwIfAborted();
    return NextResponse.json(startLinkingRun(id, resolved.agent), { status: 202 });
  }, CONTEXT);
}

export async function GET(req: Request) {
  return handle(async () => NextResponse.json(readSelectedRun(req, readLinkingRun(workspaceId(req)))), CONTEXT);
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const id = workspaceId(req);
    return NextResponse.json({ run: cancelLinkingRun(id, requireRunId(req)) } satisfies RunRead<LinkingSnapshot>);
  }, CONTEXT);
}
