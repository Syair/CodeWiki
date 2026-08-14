/**
 * Monday catch-up surface (ADR-0012) + review queue actions (ADR-0021).
 *
 *   GET  → compute the delta from the user's baseline (lastReviewedSha, or the
 *          modal generated_at_sha on first run) to HEAD, plus the review queue.
 *   POST {op:"mark-reviewed"}      → advance the baseline to HEAD, snapshot
 *                                    existing page identities, and clear the
 *                                    per-user reviewed-set (bulk accept).
 *   POST {op:"accept", pageId}     → dismiss one grown page into the reviewed-set.
 *   POST {op:"discard", pageId, force?} → delete a grown page (warn-and-promote):
 *          inbound links return needsConfirm unless force; children promote up.
 *
 * Baseline *selection* lives here; the engine (computeCatchup) stays pure.
 * Merge is intentionally absent — it is a handoff to the gated /wiki/consolidate
 * surface (ADR-0021), performed by the client, never inline here.
 */

import { NextResponse } from "next/server";
import { systemGit } from "@/lib/git";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { markReviewed, markPageReviewed } from "@/lib/projects/registry";
import { loadCatchup } from "@/lib/catchup/load";
import { inspectDiscard, applyDiscard } from "@/lib/wiki/discard";
import { HttpError, handle, jsonError, parseJson, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body =
  | { op: "mark-reviewed" }
  | { op: "accept"; pageId?: unknown }
  | { op: "discard"; pageId?: unknown; force?: unknown };

export async function GET() {
  const target = await resolveAppWikiTarget();
  return NextResponse.json(
    await loadCatchup(target.cwd, target.wikiDir, target.project),
  );
}

/** A grown page's id from a review-queue action, or a 400 if the body omits it. */
function requirePageId(pageId: unknown, op: string): string {
  if (typeof pageId !== "string" || !pageId) {
    throw new HttpError(400, `${op} requires a pageId`);
  }
  return pageId;
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (typeof body !== "object" || body === null || !("op" in body)) {
      throw new HttpError(400, "Missing op");
    }

    const { cwd, wikiDir, project } = await requireProjectTarget();

    if (body.op === "mark-reviewed") {
      const sha = await systemGit.headSha(cwd);
      if (!sha) {
        throw new HttpError(
          409,
          "Cannot mark reviewed: no git HEAD in the target project",
        );
      }
      // markReviewed captures every existing identity under the generation
      // lock, not only today's reviewable provenance. Provenance is an origin
      // marker; if an outline page later becomes direct/selection, it is still
      // an update rather than a creation.
      const updated = await markReviewed(project.path, sha);
      return NextResponse.json({
        ok: true,
        lastReviewedSha: updated.lastReviewedSha,
        lastReviewedAt: updated.lastReviewedAt,
      });
    }

    if (body.op === "accept") {
      await markPageReviewed(project.path, requirePageId(body.pageId, "accept"));
      return NextResponse.json({ ok: true });
    }

    if (body.op === "discard") {
      const pageId = requirePageId(body.pageId, "discard");
      const inspection = await inspectDiscard(wikiDir, pageId);
      if (!inspection.found) throw new HttpError(404, "Page not found (already gone?)");
      // Warn before breaking inbound links — proceed only with explicit force.
      if (inspection.inboundTitles.length > 0 && body.force !== true) {
        return NextResponse.json({
          ok: false,
          needsConfirm: true,
          inboundTitles: inspection.inboundTitles,
          childCount: inspection.childCount,
        });
      }
      const result = await applyDiscard(wikiDir, pageId);
      return NextResponse.json({ ok: true, ...result });
    }

    return jsonError('Expected { op: "mark-reviewed" | "accept" | "discard" }', 400);
  });
}
