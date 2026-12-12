import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

const runId = z.string().min(1);
const Discard = z.object({ decision: z.literal("discard"), runId });
export const Approval = z.object({
  decision: z.literal("approve"),
  runId,
  revision: z.string().min(1),
});

type Review = { cwd: string; wikiDir: string; authority: "human"; runId: string; seenRevision: string };
type Refusal = { ok: false; code: string; message: string };

/** Only the app resolves the selected checkout and grants human approval.
 * Each operation owns its draft, extra review choices and publication result. */
export function decisionRoute<T extends z.infer<typeof Approval>>(options: {
  operation: "generate" | "update" | "enhance";
  schema: z.ZodType<T>;
  discard: (cwd: string, runId: string) => boolean;
  approve: (review: Review, body: T) => Promise<Response | Refusal>;
}) {
  const schema = z.union([Discard, options.schema]);
  return (req: Request) => handle(async () => {
    const body = await parseBody(req, schema);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    if (body.decision === "discard") {
      return options.discard(cwd, body.runId)
        ? NextResponse.json({ discarded: true })
        : jsonError("This proposal is no longer current or is being approved. Reload to review it.", HTTP_STATUS.conflict);
    }
    const review: Review = { cwd, wikiDir, authority: "human", runId: body.runId, seenRevision: body.revision };
    const result = await options.approve(review, body);
    if (result instanceof Response) return result;
    const status = result.code === "no-proposal" ? "not-found"
      : result.code === "forbidden" || result.code === "busy" ? result.code
      : result.code === "invalid" && options.operation === "enhance" ? "bad-request"
      : "conflict";
    return jsonError(result.message, HTTP_STATUS[status]);
  }, `api/feature-map/${options.operation}/decision`);
}
