import { NextResponse } from "next/server";
import { Approval, decisionRoute } from "../../decision";
import { bindingId } from "@/lib/wiki/map-integrator/binding-store";
import {
  approveChartEnhancement,
  discardChartEnhancement,
} from "@/lib/wiki/map-generation/chart-enhancement";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = decisionRoute({
  operation: "enhance",
  schema: Approval,
  discard: discardChartEnhancement,
  async approve(review) {
    const result = await approveChartEnhancement(review);
    if (!result.ok) return result;
    // The Page is written either way. A binding that was refused is said
    // here, with the record to retry it by.
    const binding = result.bindings.find((outcome) => outcome.state === "refused") ?? null;
    return NextResponse.json({
      page: result.page,
      target: result.target,
      binding:
        binding?.state === "refused"
          ? { state: "failed", message: binding.message, retry: bindingId(binding.target) }
          : { state: "bound" },
    });
  },
});
