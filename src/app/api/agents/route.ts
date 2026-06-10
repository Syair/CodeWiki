import { NextResponse, type NextRequest } from "next/server";
import { detectAgents, rescan, type AgentStatus } from "@/lib/agents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SerializedAgent = Omit<AgentStatus, "invokeArgs">;

function serialize(agents: AgentStatus[]): SerializedAgent[] {
  // invokeArgs is an internal spawn detail — clients never invoke a CLI
  // themselves, they pass an agentId to a server route that does.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return agents.map(({ invokeArgs, ...rest }) => rest);
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const agents = url.searchParams.get("rescan") === "1" ? rescan() : detectAgents();
  return NextResponse.json({ agents: serialize(agents) });
}
