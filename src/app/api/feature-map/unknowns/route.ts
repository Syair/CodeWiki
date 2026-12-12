import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HTTP_STATUS, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { UnknownReviewSchema } from "@/lib/wiki/feature-map/unknowns";
import { draftOfMap } from "@/lib/wiki/map-integrator/draft";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";

export const runtime = "nodejs";
const Body = z.strictObject({ revision: z.string().min(1), reviews: z.array(UnknownReviewSchema).min(1) });

/** Review the saved questions without spending an Agent call or accepting a replacement map. */
export function POST(req: Request) {
  return handle(async () => {
    const { revision, reviews } = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    const read = await readFeatureMap(wikiDir);
    if (read.load.status !== "ok" || read.revision !== revision) {
      return jsonError("This Feature map changed. Reload to review the current questions.", HTTP_STATUS.conflict);
    }
    const result = await integrateFeatureMap({
      cwd, wikiDir, authority: "human", baseRevision: revision,
      draft: draftOfMap(read.load.map), unknownReviews: reviews,
    });
    if (!result.ok) return jsonError(result.message, result.code === "busy" ? HTTP_STATUS.busy : HTTP_STATUS.conflict);
    return NextResponse.json({ revision: result.revision });
  }, "api/feature-map/unknowns");
}
