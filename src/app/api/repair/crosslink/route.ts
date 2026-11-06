/**
 * HTTP adapter for one page-graph cross-link fix (drift dashboard → Page graph).
 *
 * The operation itself lives in `@/lib/wiki/refresh/crosslink-repair`, so this handler
 * only parses the request, resolves the **WikiTarget**, and answers with the
 * outcome class and wording the operation gives each result, as the Live
 * endpoint's `repair_crosslink` does. Not auto-committed: git stays the undo,
 * like consolidation.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { crossLinkRepairOutcome } from "@/lib/wiki/refresh/crosslink-repair";
import { repairCrossLinkOp } from "@/lib/wiki/operations/operations";
import { handle, HTTP_STATUS, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: z.string().min(1),
  from: z.string().min(1),
  /** New target title, or null to remove the link (unwrap to text). */
  to: z.string().min(1).nullable(),
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd: z.string().optional(),
});

export async function POST(req: Request) {
  return handle(async () => {
    const { cwd, ...input } = await parseBody(req, BodySchema);
    const target = await requireProjectTarget({ cwd });
    // The web app acts for the person using it (ADR-0059).
    const result = await repairCrossLinkOp(target, input, "human");
    if (result.status === "repaired") return NextResponse.json({ ok: true, count: result.count });
    const { outcome, message } = crossLinkRepairOutcome(result, input);
    return jsonError(message, outcome === "ok" ? 200 : HTTP_STATUS[outcome]);
  }, "api/repair/crosslink");
}
