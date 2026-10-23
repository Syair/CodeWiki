import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import {
  clearAllPlanningDecisions,
  hidePlanningProposal,
  restorePlanningDecision,
} from "@/lib/wiki/planning/planning-decision-ops";
import { handle, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Action = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("hide"),
    pageId: z.string().min(1),
    reason: z.enum(["duplicate", "defer", "not-useful"]),
    matchedPageId: z.string().min(1).optional(),
  }),
  z.object({ op: z.literal("restore"), key: z.string().min(1) }),
  z.object({ op: z.literal("clear") }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    const action = Action.parse(await parseJson<unknown>(req));
    const { cwd } = await resolveAppWikiTarget();
    if (action.op === "hide") return opResponse(await hidePlanningProposal({ cwd, ...action }));
    if (action.op === "restore") return opResponse(await restorePlanningDecision({ cwd, key: action.key }));
    return opResponse(await clearAllPlanningDecisions({ cwd }));
  });
}
