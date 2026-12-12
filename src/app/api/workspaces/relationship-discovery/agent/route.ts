import { NextResponse } from "next/server";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { rejectUnsafeCrossOriginRequest } from "@/lib/http/request-origin";
import { DiscoveryAgentRequest, DiscoveryAgentRun, discoveryProof } from "@/lib/wiki/relationship-discovery/agent-contract";
import { readAgentDiscoveryRun } from "@/lib/wiki/relationship-discovery/run";
import { LOCAL_TOKEN_ENV } from "../../../../../../bin/local-auth.mjs";
import { startWorkspaceDiscovery } from "../start";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/relationship-discovery/agent";

function localApp(req: Request) {
  const token = process.env[LOCAL_TOKEN_ENV];
  if (!token || req.headers.has("origin") || rejectUnsafeCrossOriginRequest(req)) {
    throw new HttpError(403, "Use the running local CodeWiki app.");
  }
  return token;
}

/** The challenge discloses no run data or credential. */
export async function GET(req: Request) {
  return handle(async () => {
    const token = localApp(req);
    const challenge = new URL(req.url).searchParams.get("challenge");
    if (!challenge || !/^[0-9a-f]{64}$/.test(challenge)) throw new HttpError(400, "Invalid challenge.");
    return NextResponse.json({ proof: discoveryProof(token, challenge) }, { headers: { "Cache-Control": "no-store" } });
  }, CONTEXT);
}

/** Both actions require the local token. The browser's decision route stays separate. */
export async function POST(req: Request) {
  return handle(async () => {
    localApp(req);
    const body = await parseBody(req, DiscoveryAgentRequest, { bytes: 4096, timeMs: 5000 });
    const run = body.action === "start"
      ? await startWorkspaceDiscovery(body.workspaceId, { agentId: body.agentId }, req.signal, body.scope)
      : await readAgentDiscoveryRun(body.workspaceId, body.runId, body.scope);
    return NextResponse.json({ run: DiscoveryAgentRun.parse(run) }, { status: body.action === "start" ? 202 : 200 });
  }, CONTEXT);
}
