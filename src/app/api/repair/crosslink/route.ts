/**
 * HTTP adapter for one page-graph cross-link fix (drift dashboard → Page graph).
 *
 * The operation itself lives in `@/lib/wiki/crosslink-repair`, so this handler
 * only parses the request, resolves the **WikiTarget**, and maps the operation's
 * outcomes onto status codes — the shape every `/api/outline/*` route already
 * has. Not auto-committed: git stays the undo, like consolidation.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { repairCrossLink } from "@/lib/wiki/freshness/crosslink-repair";
import { internalError, jsonError } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: z.string().min(1),
  from: z.string().min(1),
  /** New target title, or null to remove the link (unwrap to text). */
  to: z.string().min(1).nullable(),
});

export async function POST(req: Request) {
  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch {
    return jsonError("Invalid request body", 400);
  }

  const { cwd, wikiDir } = await resolveAppWikiTarget();

  try {
    // The web app acts for the person using it (ADR-0059).
    const result = await repairCrossLink(body, { cwd, wikiDir }, { authority: "human" });
    switch (result.status) {
      case "repaired":
        return NextResponse.json({ ok: true, count: result.count });
      case "not-found":
        return jsonError(`Page "${result.slug}" not found`, 404);
      case "no-such-target":
        return jsonError(`No page titled "${result.title}"`, 400);
      case "no-such-link":
        return jsonError(
          `No cross-link to "${result.from}" found in "${body.slug}" — the page may have changed.`,
          409,
        );
      case "invalid":
        return jsonError(result.errors.join(" "), 400);
    }
  } catch (err) {
    // Disk full, permissions, .codewiki/ vanished mid-write. The reason is an
    // absolute path away from the client; it goes to the terminal instead.
    return internalError(`api/repair/crosslink "${body.slug}"`, err);
  }
}
