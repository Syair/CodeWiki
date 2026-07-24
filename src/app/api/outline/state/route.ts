import { NextResponse } from "next/server";
import { planningSnapshot } from "@/lib/wiki/planning-ops";
import { handle, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/outline/state
 *
 * Returns the full snapshot for the current project. Cheap; the PlanShell
 * polls this every ~1s while in a non-terminal phase.
 *
 * The optional `cwd` override is validated against the registry (409 for an
 * unknown path) because the snapshot is keyed on it: `getState` is a
 * get-or-create over a process-global store that nothing evicts, so an
 * unchecked query param would mint — and keep — one run state per distinct
 * value a caller invented.
 */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const cwdOverride = url.searchParams.get("cwd") ?? undefined;
    const { cwd } = await requireProjectTarget({ cwd: cwdOverride });
    return NextResponse.json(planningSnapshot(cwd));
  });
}
