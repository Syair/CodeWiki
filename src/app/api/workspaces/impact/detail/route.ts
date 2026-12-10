import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { IMPACT_INPUT_TIMEOUT_MS, MAX_IMPACT_DETAIL_REQUEST_BYTES, workspaceImpactDetailOp } from "@/lib/wiki/operations/workspace-impact-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const input = await parseBody(req, z.unknown(), { bytes: MAX_IMPACT_DETAIL_REQUEST_BYTES, timeMs: IMPACT_INPUT_TIMEOUT_MS });
    const detail = await workspaceImpactDetailOp(input, { signal: req.signal });
    return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
  }, "api/workspaces/impact/detail");
}
