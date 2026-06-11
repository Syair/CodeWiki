/**
 * Apply one accepted repair: re-point a single reference's anchor in a page's
 * frontmatter. The original reference travels with the request so a stale
 * proposal (page regenerated since it was made) is rejected instead of
 * clobbering the wrong entry.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { ReferenceSchema } from "@/lib/wiki/schema";
import { getTargetCwd } from "@/lib/wiki/target";
import { applyRepair } from "@/lib/drift";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: z.string().min(1),
  refIndex: z.number().int().nonnegative(),
  original: ReferenceSchema,
  replacement: ReferenceSchema,
});

export async function POST(req: Request) {
  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch {
    return new Response("Invalid request body", { status: 400 });
  }

  const cwd = await getTargetCwd();
  const result = await applyRepair(
    body.slug,
    body.refIndex,
    body.original,
    body.replacement,
    cwd,
  );

  switch (result.kind) {
    case "ok":
      return NextResponse.json({ ok: true });
    case "not-found":
      return new Response(result.message, { status: 404 });
    case "mismatch":
      return new Response(result.message, { status: 409 });
    case "invalid":
      return new Response(result.message, { status: 400 });
  }
}
