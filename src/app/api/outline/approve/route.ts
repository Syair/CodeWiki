import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { approveOutlineWithBacklog } from "@/lib/wiki/planning/planning-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  pageIds: z.array(z.string().min(1)).min(1),
});

/**
 * POST /api/outline/approve
 *
 * Accepts the subset of draft pages the user wants to generate, seeds the
 * batch queue, transitions phase → "batching", and kicks off the bounded-
 * concurrency runner. Returns the post-seed snapshot immediately.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid body",
        issues: parsed.error.issues.map(
          (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
        ),
      },
      { status: 400 },
    );
  }
  const { agentId, model, effort, pageIds } = parsed.data;

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  return opResponse(
    await approveOutlineWithBacklog({
      cwd,
      wikiDir,
      agentId,
      model,
      effort,
      pageIds,
    }),
  );
}
