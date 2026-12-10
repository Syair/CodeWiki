import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { AgentSelectionFields } from "@/app/api/preamble";
import type { Agent } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { agentResolutionOutcome, resolveAgent } from "@/lib/agents/resolve";
import { OperationError } from "@/lib/outcome";
import type { RunRead } from "@/lib/runs/run-model";
import { publicText } from "@/lib/wiki/relationship-discovery/proposal";
import {
  cancelDiscoveryRun, prepareDiscoveryStart, readDiscoveryRun, requireDiscoverySlot, startDiscoveryRun,
  type DiscoverySnapshot,
} from "@/lib/wiki/relationship-discovery/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/relationship-discovery";

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) throw new HttpError(400, "Name the Workspace with ?id=<workspace id>.");
  return id;
}

function cliSelection({ agentId, model, effort }: { agentId: string; model?: string; effort?: string }): Agent | null {
  if (!AGENTS.some(({ id, transport }) => id === agentId && transport === "cli")) return null;
  // The CLI selection identifies a pack-only review. Even probing the
  // executable is unnecessary when this run cannot invoke it.
  return {
    id: agentId, model: model ?? null, effort: effort ?? null, version: null, toolChannel: null,
    async invoke() { throw new Error("The discovery CLI selection is pack-only."); },
  };
}

export async function POST(req: Request) {
  return handle(async () => {
    const id = workspaceId(req);
    const selection = await parseBody(req, z.strictObject(AgentSelectionFields));
    requireDiscoverySlot(id);
    const input = await prepareDiscoveryStart(id, req.signal);
    let agent = cliSelection(selection);
    if (!agent) {
      // Share capacity with other operations in this checkout. Discovery owns
      // its usage and does not install the project's Planning telemetry sink.
      const resolved = await resolveAgent({ ...selection, policy: { capacityKey: input.agentCwd } });
      if (!resolved.ok) throw new OperationError(agentResolutionOutcome(resolved.reason), publicText(resolved.message, 360));
      agent = resolved.agent;
    }
    req.signal.throwIfAborted();
    return NextResponse.json(startDiscoveryRun({ ...input, agent }), { status: 202 });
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
