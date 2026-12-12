import { z } from "zod";
import { editOutline, type EditAction as EditActionType } from "@/lib/wiki/planning/planning-ops";
import type { Same } from "@/lib/wiki/operations/wire-schemas";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EditAction = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("rename"),
    id: z.string().min(1),
    title: z.string().min(1).max(120),
  }),
  z.object({
    op: z.literal("delete"),
    id: z.string().min(1),
  }),
  z.object({
    op: z.literal("update"),
    id: z.string().min(1),
    purpose: z.string().optional(),
    topic: z.string().optional(),
    type: z.enum(PAGE_TYPES).optional(),
  }),
  z.object({
    op: z.literal("add"),
    title: z.string().min(1).max(120),
    type: z.enum(PAGE_TYPES).default("flow"),
    topic: z.string().min(1),
    purpose: z.string().default(""),
  }),
]);
true satisfies Same<z.infer<typeof EditAction>, EditActionType>;

/**
 * POST /api/outline/edit
 *
 * Mutates the draft outline. Only valid while phase === "review". Body is
 * one of the discriminated EditAction variants.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { reviewRevision, ...action } = await parseBody(req,
      EditAction.and(z.object({ reviewRevision: z.string().regex(/^[0-9a-f]{64}$/) })));
    const { cwd } = await requireProjectTarget(req);
    return opResponse(editOutline({ cwd, action, reviewRevision }));
  });
}
