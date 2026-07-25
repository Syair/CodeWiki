import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { cancelOutlineWithThroughput } from "@/lib/wiki/planning-ops";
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
export async function POST() {
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  return opResponse(await cancelOutlineWithThroughput({ cwd, wikiDir }));
}
