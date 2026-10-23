import { NextResponse, type NextRequest } from "next/server";
import { detectAgents, rescan } from "@/lib/agents/detect-cache";
import { type AgentStatus } from "@/lib/agents/detect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SerializedAgent = Omit<AgentStatus, "invokeArgs">;

function serialize(agents: AgentStatus[]): SerializedAgent[] {
  // invokeArgs is an internal execution detail. API credentials never enter
  // AgentStatus at all, so clients receive only the environment variable name.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return agents.map(({ invokeArgs, ...rest }) => rest);
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const agents =
    url.searchParams.get("rescan") === "1" ? await rescan() : await detectAgents();
  return NextResponse.json({ agents: serialize(agents) });
}
