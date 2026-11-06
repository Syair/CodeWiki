import { handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { cancelOutlineWithThroughput } from "@/lib/wiki/planning/planning-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/outline/cancel
 *
 * Hard cancel for the in-flight outline run. Behaviour depends on phase
 * (see `cancelOutline`): surveying/outlining abort → error; review discards
 * the draft → idle; batching aborts in-flight + drops queued → summary;
 * summary/error clear the finished run → idle. Never errors.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { cwd, wikiDir } = await requireProjectTarget({
      cwd: new URL(req.url).searchParams.get("cwd") ?? undefined,
    });
    return opResponse(await cancelOutlineWithThroughput({ cwd, wikiDir }));
  });
}
