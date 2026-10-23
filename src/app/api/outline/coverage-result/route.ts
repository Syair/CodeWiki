import { NextResponse } from "next/server";
import { coveragePlanResult } from "@/lib/wiki/planning/planning-ops";
import { handle, jsonError, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS = {
  "bad-request": 400,
  "not-found": 404,
  conflict: 409,
  internal: 500,
} as const;

/**
 * GET /api/outline/coverage-result
 *
 * The actual Coverage delta for a scoped Plan run (COD-73). Recomputes live
 * Coverage and diffs it against the run's snapshotted baseline. The Summary
 * view calls this once the batch is terminal (and again after a retry). 400 if
 * the current run wasn't launched from Coverage. A `cwd` query override must
 * name a registered project (409 otherwise) — it selects a run's state.
 */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const cwdOverride = url.searchParams.get("cwd") ?? undefined;
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: cwdOverride });
    const r = await coveragePlanResult({ cwd, wikiDir });
    if (!r.ok) return jsonError(r.error.message, STATUS[r.error.code]);
    return NextResponse.json(r.result);
  });
}
