import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { rejectUnsafeCrossOriginRequest } from "@/lib/http/request-origin";
import { IMPACT_INPUT_TIMEOUT_MS, MAX_IMPACT_DETAIL_REQUEST_BYTES, workspaceImpactEvidenceOp } from "@/lib/wiki/operations/workspace-impact-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const refusal = rejectUnsafeCrossOriginRequest(req);
  if (refusal) return refusal;
  return handle(async () => {
    const input = await parseBody(req, z.unknown(), { bytes: MAX_IMPACT_DETAIL_REQUEST_BYTES, timeMs: IMPACT_INPUT_TIMEOUT_MS });
    const detail = await workspaceImpactEvidenceOp(input, { signal: req.signal });
    return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
  }, "api/workspaces/impact/detail");
}
