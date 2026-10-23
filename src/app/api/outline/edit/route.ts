import { NextResponse } from "next/server";
import { z } from "zod";
import { getTargetCwd } from "@/lib/wiki/runtime/target";
import { editOutline } from "@/lib/wiki/planning/planning-ops";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";
import { handle, parseJson } from "@/app/api/http";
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

/**
 * POST /api/outline/edit
 *
 * Mutates the draft outline. Only valid while phase === "review". Body is
 * one of the discriminated EditAction variants.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<unknown>(req);
    const parsed = EditAction.safeParse(body);
    if (!parsed.success) {
      // A structured 400 carrying per-field issues — richer than the bare
      // `{ error }` shape, and preserved by the client's readActionResponse.
      return NextResponse.json(
        {
          error: "Invalid edit",
          issues: parsed.error.issues.map(
            (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
          ),
        },
        { status: 400 },
      );
    }

    const cwd = await getTargetCwd();
    return opResponse(editOutline({ cwd, action: parsed.data }));
  });
}
