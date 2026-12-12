import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import {
  applyStructuralRepair,
  previewStructuralRepair,
  type StructuralRepairRefusal,
} from "@/lib/wiki/map-integrator/structural-repair";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const unit = z.string().trim().min(1);

const Repair = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("add"), reference: unit }),
  z.strictObject({ kind: z.literal("replace"), reference: unit, with: unit }),
  z.strictObject({ kind: z.literal("remove"), reference: unit }),
  z.strictObject({ kind: z.literal("retire"), successors: z.array(z.string().min(1)) }),
]);

const Body = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("preview"), featureId: z.string().min(1), repair: Repair }),
  z.object({
    decision: z.literal("apply"),
    featureId: z.string().min(1),
    repair: Repair,
    /** The map revision the reviewer was shown. */
    revision: z.string().min(1),
  }),
]);

const STATUS: Record<StructuralRepairRefusal["code"], FailureOutcome> = {
  forbidden: "forbidden",
  busy: "busy",
  "not-found": "not-found",
  conflict: "conflict",
  "revision-conflict": "conflict",
  invalid: "bad-request",
  "last-reference": "bad-request",
};

/**
 * POST /api/feature-map/repair
 *
 * A person may add a Reference or replace a line range in any state. Other
 * replacements, removal and retirement still require Broken evidence.
 * `preview` returns the change as the review shows it and the map revision it
 * was built on, and writes nothing. `apply` writes the same repair through the
 * Map integrator, only against that revision. No Agent is called.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    // The person who reviewed the repair in the web app.
    const scope = { cwd, wikiDir, authority: "human" as const, featureId: body.featureId, repair: body.repair };
    const result =
      body.decision === "preview"
        ? await previewStructuralRepair(scope)
        : await applyStructuralRepair({ ...scope, seenRevision: body.revision });
    if (!result.ok) return jsonError(result.message, HTTP_STATUS[STATUS[result.code]]);
    return NextResponse.json(result);
  }, "api/feature-map/repair");
}
