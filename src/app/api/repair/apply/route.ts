/**
 * Apply one accepted repair: re-point a single reference's anchor in a page's
 * frontmatter. The original reference travels with the request so a stale
 * proposal (page regenerated since it was made) is rejected instead of
 * clobbering the wrong entry.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { ReferenceSchema } from "@/lib/wiki/schema";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { applyRepair } from "@/lib/drift";
import { jsonError } from "@/app/api/http";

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
    return jsonError("Invalid request body", 400);
  }

  const { wikiDir } = await resolveAppWikiTarget();
  let result: Awaited<ReturnType<typeof applyRepair>>;
  try {
    result = await applyRepair(
      body.slug,
      body.refIndex,
      body.original,
      body.replacement,
      wikiDir,
    );
  } catch (err) {
    // Disk full, permissions, .codewiki/ vanished mid-write — surface a
    // clean error instead of an unhandled 500.
    console.error(`[api/repair/apply] Failed for "${body.slug}":`, err);
    return jsonError(
      `Failed to write the repaired page: ${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }

  switch (result.kind) {
    case "ok":
      return NextResponse.json({ ok: true });
    case "not-found":
      return jsonError(result.message, 404);
    case "mismatch":
      return jsonError(result.message, 409);
    case "invalid":
      return jsonError(result.message, 400);
  }
}
