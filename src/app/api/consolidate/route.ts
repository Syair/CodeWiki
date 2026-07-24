/**
 * Consolidation surface (ADR-0015).
 *
 *   GET  → accumulation status (is it "due"?) + the enriched proposal
 *          (merge / re-parent candidates resolved to page refs).
 *   POST {op:"apply", merges, reparents} → apply the approved ops and advance
 *          the marker.
 *   POST {op:"mark-consolidated"} → dismiss: advance the marker without applying.
 *
 * Detection/apply engines stay pure/unit-tested in `consolidate*.ts`; this
 * route is the thin HTTP + marker layer. Applies are NOT auto-committed to git
 * — the user (or their agent) commits, keeping "git is the undo" explicit.
 */

import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { getCurrentProject, markConsolidated } from "@/lib/projects/registry";
import {
  buildRoutingMap,
  loadOrBuildRoutingMap,
  loadRoutingMap,
  pageInputsFromDisk,
  type RoutingMap,
} from "@/lib/wiki/routing-map";
import {
  proposeConsolidation,
  consolidationStatus,
  enrichProposal,
} from "@/lib/wiki/consolidate";
import {
  applyConsolidation,
  type MergeOp,
  type ReparentOp,
} from "@/lib/wiki/consolidate-apply";
import { handle, HttpError, jsonError, parseJson, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `loadOrBuildRoutingMap` without the persist. The load-or-build idiom (COD-47)
 * rebuilds *and writes* a missing map, which is right for the writers that call
 * it — and wrong under a GET: a safe method must not `mkdir` a `.codewiki/`
 * into a repo whose wiki was never generated just because someone opened the
 * Consolidate tab. The rebuild itself is cheap and the map is derivable from
 * frontmatter (ADR-0013), so a read can simply keep its copy in memory.
 */
async function readRoutingMap(wikiDir: string): Promise<RoutingMap> {
  return (
    (await loadRoutingMap(wikiDir)) ??
    buildRoutingMap(await pageInputsFromDisk(wikiDir))
  );
}

export async function GET() {
  const project = await getCurrentProject();
  const { wikiDir } = await resolveAppWikiTarget();
  const map = await readRoutingMap(wikiDir);
  const status = consolidationStatus(map, project?.lastConsolidatedPageCount ?? null);
  const proposal = enrichProposal(proposeConsolidation(map), map);
  return NextResponse.json({ status, proposal });
}

type Body =
  | { op: "mark-consolidated" }
  | { op: "apply"; merges?: MergeOp[]; reparents?: ReparentOp[] };

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (typeof body !== "object" || body === null || !("op" in body)) {
      throw new HttpError(400, 'Expected { op: "apply" | "mark-consolidated" }');
    }
    const { wikiDir, project } = await requireProjectTarget();

    if (body.op === "mark-consolidated") {
      const map = await loadOrBuildRoutingMap(wikiDir);
      const updated = await markConsolidated(project.path, map.pages.length);
      return NextResponse.json({
        ok: true,
        baseline: updated.lastConsolidatedPageCount,
        lastConsolidatedAt: updated.lastConsolidatedAt,
      });
    }

    if (body.op === "apply") {
      // The ordering invariant (merges before reparents) and partial-failure
      // accounting live in the domain (applyConsolidation), not this handler.
      const results = await applyConsolidation(wikiDir, {
        merges: body.merges ?? [],
        reparents: body.reparents ?? [],
      });
      const map = await loadOrBuildRoutingMap(wikiDir);
      const updated = await markConsolidated(project.path, map.pages.length);
      return NextResponse.json({
        ok: results.failed.length === 0,
        results,
        baseline: updated.lastConsolidatedPageCount,
      });
    }

    return jsonError('Expected { op: "apply" | "mark-consolidated" }', 400);
  });
}
