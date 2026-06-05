import { NextResponse, type NextRequest } from "next/server";
import { detectAgents, rescan, type AgentStatus } from "@/lib/agents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SerializedAgent = Omit<AgentStatus, "buildArgs">;

function serialize(agents: AgentStatus[]): SerializedAgent[] {
  // buildArgs is a function — strip before JSON.stringify so the route can
  // serialize cleanly. Callers that want to invoke the agent should go
  // through POST /api/chat, which has access to the live buildArgs.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return agents.map(({ buildArgs, ...rest }) => rest);
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const agents = url.searchParams.get("rescan") === "1" ? rescan() : detectAgents();
  return NextResponse.json({ agents: serialize(agents) });
}
