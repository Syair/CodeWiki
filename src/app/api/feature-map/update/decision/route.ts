import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import { approveFeatureUpdate, discardFeatureUpdate } from "@/lib/wiki/map-generation/feature-update";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("approve"),
    runId: z.string().min(1),
    /** The map revision the reviewer was shown. */
    revision: z.string().min(1),
  }),
  z.object({ decision: z.literal("discard"), runId: z.string().min(1) }),
]);

/** A refusal of the write as the status its class has on every route. */
const STATUS: Record<string, FailureOutcome> = {
  forbidden: "forbidden",
  busy: "busy",
  "no-proposal": "not-found",
};

/**
 * POST /api/feature-map/update/decision
 *
 * What the reviewer decided about a Feature update. `approve` writes it
 * through the Map integrator, against the map revision the reviewer was
 * shown, and captures that one Feature's evidence again. `discard` drops it.
 * Neither calls an Agent, and the body names the run, never the Feature's text.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    if (body.decision === "discard") {
      return NextResponse.json({ discarded: discardFeatureUpdate(cwd, body.runId) });
    }
    const result = await approveFeatureUpdate({
      cwd,
      wikiDir,
      // The person who approved the update in the web app.
      authority: "human",
      runId: body.runId,
      seenRevision: body.revision,
    });
    if (!result.ok) return jsonError(result.message, HTTP_STATUS[STATUS[result.code] ?? "conflict"]);
    return NextResponse.json({ revision: result.revision, captured: result.captured });
  }, "api/feature-map/update/decision");
}
