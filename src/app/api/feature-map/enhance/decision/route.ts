import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import { bindingId } from "@/lib/wiki/map-integrator/binding-store";
import {
  approveChartEnhancement,
  discardChartEnhancement,
} from "@/lib/wiki/map-generation/chart-enhancement";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("approve"),
    runId: z.string().min(1),
    /** The Page revision the reviewer was shown the diff against. */
    revision: z.string().min(1),
  }),
  z.object({ decision: z.literal("discard"), runId: z.string().min(1) }),
]);

const STATUS: Record<string, FailureOutcome> = {
  "no-proposal": "not-found",
  invalid: "bad-request",
  busy: "busy",
  forbidden: "forbidden",
  conflict: "conflict",
};

/**
 * POST /api/feature-map/enhance/decision
 *
 * What the reviewer decided about the State chart an enhancement proposes.
 * `approve` writes the one Page, as a Direct authoring update refused if the
 * Page changed since the proposal, and then binds the chart to its Feature. `discard` drops the proposal. Neither
 * calls an Agent, and the body names the run, never the Page body.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { runId } = body;
    const { cwd, wikiDir } = await requireProjectTarget(req);
    if (body.decision === "discard") {
      return NextResponse.json({ discarded: discardChartEnhancement(cwd, runId) });
    }
    const result = await approveChartEnhancement({
      cwd,
      wikiDir,
      // The person who approved the chart in the web app.
      authority: "human",
      runId,
      seenRevision: body.revision,
    });
    if (!result.ok) return jsonError(result.message, HTTP_STATUS[STATUS[result.code] ?? "conflict"]);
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
  }, "api/feature-map/enhance/decision");
}
