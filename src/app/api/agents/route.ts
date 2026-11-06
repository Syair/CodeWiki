import { NextResponse, type NextRequest } from "next/server";
import { detectAgents, rescan } from "@/lib/agents/detect-cache";
import type { AgentStatus, DetectedAgent } from "@/lib/agents/detect";
import { handle } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function serialize(agents: AgentStatus[]): DetectedAgent[] {
  // invokeArgs is an internal execution detail.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return agents.map(({ invokeArgs, ...rest }) => rest);
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    const url = new URL(req.url);
    const agents =
      url.searchParams.get("rescan") === "1" ? await rescan() : await detectAgents();
    return NextResponse.json({ agents: serialize(agents) });
  }, "api/agents");
}
