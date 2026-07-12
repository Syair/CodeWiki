import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { startCoveragePlan } from "@/lib/wiki/outline-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  cwd?: string;
  /** Optional scout-call budget — how many Planning slices scout. Server clamps it. */
  scoutBudget?: number;
  /** Optional proposed-page budget — how many proposals reach review. Server clamps it. */
  pageBudget?: number;
};

/**
 * POST /api/outline/start-coverage
 *
 * Kicks off a Coverage planning batch (COD-94, ADR-0031). The server builds
 * deterministic Planning slices from the whole live Gap list, selects a
 * budget-bounded, Area-diverse subset, and drives bounded parallel scouts + one
 * merge pass into the same review/approve/batch machinery as /api/outline/start.
 * The body may set `scoutBudget`/`pageBudget` but never asserts which files or
 * tiers. 409 if a run is already in flight; 400 if there is nothing to plan.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId) throw new HttpError(400, "Missing agentId");
    for (const k of ["scoutBudget", "pageBudget"] as const) {
      if (body[k] !== undefined && typeof body[k] !== "number") {
        throw new HttpError(400, `${k} must be a number`);
      }
    }

    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
    return opResponse(
      await startCoveragePlan({
        cwd,
        wikiDir,
        agentId: body.agentId,
        model: body.model,
        scoutBudget: body.scoutBudget,
        pageBudget: body.pageBudget,
      }),
    );
  });
}
