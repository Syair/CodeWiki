import { NextResponse } from "next/server";
import { handle, requireProjectTarget } from "@/app/api/http";
import { inspectPlanningResidue } from "@/lib/wiki/planning-residue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/outline/residue
 *
 * Recomputes the current Coverage residue for the selected project. The
 * service is read-only; this endpoint deliberately disables intermediary
 * caching because source, proposals, decisions, and evidence can all change.
 */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const cwdOverride = url.searchParams.get("cwd") ?? undefined;
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: cwdOverride });
    const report = await inspectPlanningResidue({ cwd, wikiDir });
    return NextResponse.json(report, {
      headers: { "Cache-Control": "no-store" },
    });
  });
}
