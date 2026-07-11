import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { coveragePlanResult } from "@/lib/wiki/outline-ops";
import { jsonError } from "@/app/api/http";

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
 * the current run wasn't launched from Coverage.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const cwdOverride = url.searchParams.get("cwd") ?? undefined;
  const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: cwdOverride });
  const r = await coveragePlanResult({ cwd, wikiDir });
  if (!r.ok) return jsonError(r.error.message, STATUS[r.error.code]);
  return NextResponse.json(r.result);
}
