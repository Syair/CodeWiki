import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import {
  applySuccessorBinding,
  previewSuccessorBinding,
  type SuccessorBindingRefusal,
} from "@/lib/wiki/map-integrator/successor-binding";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const id = z.string().trim().min(1);

const Link = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("page"), pageId: id }),
  z.strictObject({ kind: z.literal("chart"), ownerPageId: id, chartId: id }),
]);

const Body = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("preview"), featureId: id, link: Link }),
  z.object({
    decision: z.literal("apply"),
    featureId: id,
    link: Link,
    /** The map revision the reviewer was shown. */
    revision: id,
  }),
]);

const STATUS: Record<SuccessorBindingRefusal["code"], FailureOutcome> = {
  forbidden: "forbidden",
  busy: "busy",
  "not-found": "not-found",
  conflict: "conflict",
  "revision-conflict": "conflict",
  "write-refused": "conflict",
};

/**
 * POST /api/feature-map/bind-successor
 *
 * Bind a Feature's link to a dissolved Page to the successor the wiki
 * recorded for it. `preview` names the successor and the map revision it was
 * read at, and writes nothing. `apply` writes through the Map integrator, only
 * against that revision; a link already bound answers `unchanged`.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    // The person who reviewed the binding in the web app.
    const scope = { cwd, wikiDir, authority: "human" as const, featureId: body.featureId, link: body.link };
    const result =
      body.decision === "preview"
        ? await previewSuccessorBinding(scope)
        : await applySuccessorBinding({ ...scope, seenRevision: body.revision });
    if (!result.ok) return jsonError(result.message, HTTP_STATUS[STATUS[result.code]]);
    return NextResponse.json(result);
  }, "api/feature-map/bind-successor");
}
