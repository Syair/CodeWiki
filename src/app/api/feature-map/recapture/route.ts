import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import {
  applyEvidenceRecapture,
  previewEvidenceRecapture,
  type RecaptureRefusal,
} from "@/lib/wiki/map-integrator/evidence-recapture";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("preview") }),
  /** `revision` is the map revision the reviewer was shown. */
  z.object({ decision: z.literal("apply"), revision: z.string().min(1) }),
]);

const STATUS: Record<RecaptureRefusal["code"], FailureOutcome> = {
  forbidden: "forbidden",
  busy: "busy",
  conflict: "conflict",
  "head-off-trunk": "conflict",
  "revision-conflict": "conflict",
  "write-refused": "conflict",
};

/**
 * POST /api/feature-map/recapture
 *
 * Capture again, at HEAD on the Trunk, the Map evidence whose capture names a
 * commit off the Trunk's first-parent line. `preview` lists each Feature that
 * holds one and whether it is captured again or needs a run to judge it, and
 * writes nothing; `apply` writes through the Map integrator, only against the
 * map revision the preview was read at. No Agent is called.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    // The person who reviewed the recapture in the web app.
    const scope = { cwd, wikiDir, authority: "human" as const };
    const result =
      body.decision === "preview"
        ? await previewEvidenceRecapture(scope)
        : await applyEvidenceRecapture({ ...scope, seenRevision: body.revision });
    if (!result.ok) return jsonError(result.message, HTTP_STATUS[STATUS[result.code]]);
    return NextResponse.json(result);
  }, "api/feature-map/recapture");
}
