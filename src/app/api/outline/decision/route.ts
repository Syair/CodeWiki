import { z } from "zod";
import {
  clearAllPlanningDecisions,
  hidePlanningProposal,
  restorePlanningDecision,
} from "@/lib/wiki/planning/planning-ops";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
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
    const action = await parseBody(req, Action);
    const { cwd } = await requireProjectTarget({
      cwd: new URL(req.url).searchParams.get("cwd") ?? undefined,
    });
    if (action.op === "hide") return opResponse(await hidePlanningProposal({ cwd, ...action }));
    if (action.op === "restore") return opResponse(await restorePlanningDecision({ cwd, key: action.key }));
    return opResponse(await clearAllPlanningDecisions({ cwd }));
  });
}
