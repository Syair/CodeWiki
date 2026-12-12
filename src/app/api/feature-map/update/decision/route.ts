import { NextResponse } from "next/server";
import { Approval, decisionRoute } from "../../decision";
import { approveFeatureUpdate, discardFeatureUpdate } from "@/lib/wiki/map-generation/feature-update";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = decisionRoute({
  operation: "update",
  schema: Approval,
  discard: discardFeatureUpdate,
  async approve(review) {
    const result = await approveFeatureUpdate(review);
    if (!result.ok) return result;
    return NextResponse.json({ revision: result.revision, captured: result.captured });
  },
});
