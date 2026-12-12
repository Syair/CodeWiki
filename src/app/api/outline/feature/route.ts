import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { FeatureIdSchema } from "@/lib/wiki/feature-map/schema";
import { planFeature } from "@/lib/wiki/planning/planning-ops";
import { MAX_PROPOSED_TITLE_CHARS } from "@/lib/wiki/planning/planning-contract";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fields = { featureId: FeatureIdSchema, token: z.string().min(1).max(100) };
const Body = z.discriminatedUnion("mode", [
  z.strictObject({ ...fields, mode: z.literal("review"), title: z.string().trim().min(1).max(MAX_PROPOSED_TITLE_CHARS).optional() }),
  z.strictObject({ ...fields, mode: z.literal("reuse"), pageId: z.string().min(1).max(100) }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    return opResponse(await planFeature({ cwd, wikiDir, ...body }));
  });
}
