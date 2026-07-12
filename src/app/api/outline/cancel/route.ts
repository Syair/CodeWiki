import { getTargetCwd } from "@/lib/wiki/target";
import { cancelOutline } from "@/lib/wiki/outline-ops";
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
  const cwd = await getTargetCwd();
  return opResponse(cancelOutline({ cwd }));
}
