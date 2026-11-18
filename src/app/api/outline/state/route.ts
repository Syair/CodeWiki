import { publicSnapshot } from "@/lib/wiki/planning/outline-state";
import { etagJson, handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/outline/state
 *
 * Returns the full snapshot for the current project, or only its phase with
 * `?fields=phase`. Cheap; the shared Planning feed polls it while a run is in
 * a non-terminal phase, keeping each representation's ETag itself, so the
 * answer is never stored (`client-validator`). The representation joins the
 * hash domain: an idle full snapshot can be byte-identical to the phase-only
 * one, and a validator must stay scoped to the request shape it answered.
 */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget(req);
    const snapshot = publicSnapshot(cwd);
    if (url.searchParams.get("fields") === "phase") {
      return etagJson(req, { phase: snapshot.phase }, { cache: "client-validator", variant: "phase" });
    }
    return etagJson(req, snapshot, { cache: "client-validator", variant: "full" });
  });
}
