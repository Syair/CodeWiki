import { NextResponse } from "next/server";
import { getTargetCwd } from "@/lib/wiki/target";
import { planningSnapshot } from "@/lib/wiki/planning-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/outline/state
 *
 * Returns the full snapshot for the current project. Cheap; the PlanShell
 * polls this every ~1s while in a non-terminal phase.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const cwdOverride = url.searchParams.get("cwd");
  const cwd = cwdOverride ?? (await getTargetCwd());
  return NextResponse.json(planningSnapshot(cwd));
}
