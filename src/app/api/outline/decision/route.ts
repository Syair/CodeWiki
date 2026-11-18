import {
  clearAllPlanningDecisions,
  hidePlanningProposal,
  PlanningDecisionActionSchema,
  restorePlanningDecision,
} from "@/lib/wiki/planning/planning-ops";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const action = await parseBody(req, PlanningDecisionActionSchema);
    const { cwd } = await requireProjectTarget(req);
    if (action.op === "hide") return opResponse(await hidePlanningProposal({ cwd, ...action }));
    if (action.op === "restore") return opResponse(await restorePlanningDecision({ cwd, key: action.key }));
    return opResponse(await clearAllPlanningDecisions({ cwd }));
  });
}
