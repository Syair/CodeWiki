import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { approveDiscoveryRun } from "@/lib/wiki/relationship-discovery/approval";
import { discardDiscoveryRun } from "@/lib/wiki/relationship-discovery/run";
import { MAX_CONNECTIONS } from "@/lib/wiki/workspace/workspace-map-file";

export const runtime = "nodejs";

const runId = z.string().min(1);
const DecisionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("discard"), runId }),
  z.strictObject({
    action: z.literal("approve"), runId,
    seenWorkspaceRevision: z.string().regex(/^(?:none|sha256:[0-9a-f]{32})$/u),
    candidateIds: z.array(z.string().regex(/^c_[0-9a-f]{64}$/u)).min(1).max(MAX_CONNECTIONS),
  }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) throw new HttpError(400, "Name the Workspace with ?id=<workspace id>.");
    const decision = await parseBody(req, DecisionSchema);
    if (decision.action === "approve") return NextResponse.json(await approveDiscoveryRun(id, decision));
    discardDiscoveryRun(id, decision.runId);
    return NextResponse.json({ discarded: true });
  }, "api/workspaces/relationship-discovery/decision");
}
