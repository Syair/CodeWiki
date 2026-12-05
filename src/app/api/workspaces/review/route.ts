/**
 * /api/workspaces/review?id=<workspace id> — a person's verdict on an
 * **External**, a **Connection** or a cross-member **Hand-over** an Agent
 * wrote through the Live endpoint or the CLI, which is marked `unverified`
 * (COD-289, COD-291).
 *
 * POST names one entry, by an External's `key`, a Connection's
 * `connectionId` or a Hand-over's `from` and `to`, and the `decision`.
 * Approving runs the checks an app write runs (a Connection's ends against
 * the members' maps and its evidence captured against their checkouts; a
 * Hand-over's two ends against the members' maps) and drops the mark, or is
 * refused naming every check that failed, with nothing written; rejecting
 * removes the entry, an External with every Connection to and from it. Every
 * verdict names the revision it was built on and is refused when the file
 * changed since.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { HandOverEndSchema } from "@/lib/wiki/workspace/workspace-map-file";
import { changeConnections, changeExternals, changeHandOvers } from "@/lib/wiki/workspace/workspace-map-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/review";

const Verdict = z.union([
  z.strictObject({ baseRevision: z.string().min(1), decision: z.enum(["approve", "reject"]), key: z.string().min(1) }),
  z.strictObject({ baseRevision: z.string().min(1), decision: z.enum(["approve", "reject"]), connectionId: z.string().min(1) }),
  z.strictObject({ baseRevision: z.string().min(1), decision: z.enum(["approve", "reject"]), from: HandOverEndSchema, to: HandOverEndSchema }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id") ?? "";
    if (id === "") throw new HttpError(400, "Name the workspace: ?id=<workspace id>");
    const verdict = await parseBody(req, Verdict);
    const approve = verdict.decision === "approve";
    // A Connection's approval is its re-verify: the same checks and write, which drop the mark.
    const written =
      "key" in verdict
        ? await changeExternals(id, verdict.baseRevision, { op: approve ? "approve" : "remove", key: verdict.key })
        : "connectionId" in verdict
          ? await changeConnections(id, verdict.baseRevision, { op: approve ? "reverify" : "remove", connectionId: verdict.connectionId })
          : await changeHandOvers(id, verdict.baseRevision, { op: approve ? "approve" : "remove", from: verdict.from, to: verdict.to });
    return NextResponse.json(written);
  }, CONTEXT);
}
