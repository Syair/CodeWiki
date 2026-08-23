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
import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { markConsolidated } from "@/lib/projects/registry";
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
import { judgeConsolidation } from "@/lib/wiki/consolidate-judge";
import {
  handle,
  HttpError,
  jsonError,
  parseJson,
  requireAgent,
  requireProjectTarget,
} from "@/app/api/http";
import { buildCoverageGraph, computeCoverage } from "@/lib/wiki/coverage";
import {
  buildAreaRefreshPlan,
  type AreaRefreshStrategy,
} from "@/lib/wiki/refresh-areas";
import {
  areaRefreshToken,
  previewAreaRefresh,
  type NamedNewArea,
} from "@/lib/wiki/refresh-areas-service";
import { applyAreaRefresh } from "@/lib/wiki/refresh-areas-apply";
import { validateAreaNames } from "@/lib/wiki/code-graph/area-naming";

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
  const { wikiDir, project } = await resolveAppWikiTarget();
  const map = await readRoutingMap(wikiDir);
  const status = consolidationStatus(map, project?.lastConsolidatedPageCount ?? null);
  const proposal = enrichProposal(proposeConsolidation(map), map);
  return NextResponse.json({ status, proposal });
}

type Body =
  | { op: "mark-consolidated" }
  | { op: "apply"; merges?: MergeOp[]; reparents?: ReparentOp[] }
  | { op: "judge"; agentId: string; model?: string; effort?: string }
  | {
      op: "refresh-areas-preview";
      strategy: AreaRefreshStrategy;
      agentId?: string;
      model?: string;
      effort?: string;
    }
  | {
      op: "refresh-areas-apply";
      strategy: AreaRefreshStrategy;
      token: string;
      names: NamedNewArea[];
      selectedAssignments?: string[];
      selectedNewAreas?: string[];
    };

const RefreshStrategySchema = z.enum(["assign", "recluster"]);
const NamedNewAreaSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1).max(80),
  purpose: z.string().min(1),
  files: z.array(z.string().min(1)),
});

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
      const results = await applyConsolidation(
        wikiDir,
        { merges: body.merges ?? [], reparents: body.reparents ?? [] },
        { cwd: project.path },
      );
      const map = await loadOrBuildRoutingMap(wikiDir);
      const updated = await markConsolidated(project.path, map.pages.length);
      return NextResponse.json({
        ok: results.failed.length === 0,
        results,
        baseline: updated.lastConsolidatedPageCount,
      });
    }

    if (body.op === "judge") {
      // Recompute from the live map rather than trusting a browser-supplied
      // proposal (the refresh-areas principle: a proposal is a view over live
      // state). Verdicts are keyed by candidate id, so the client joins them
      // to whatever rows it is showing; rows that no longer match simply stay
      // unjudged.
      const agent = await requireAgent(body.agentId, body.model, body.effort);
      const map = await readRoutingMap(wikiDir);
      const proposal = enrichProposal(proposeConsolidation(map), map);
      const outcome = await judgeConsolidation({
        proposal,
        agent,
        cwd: project.path,
      });
      if (!outcome.ok) throw new HttpError(502, outcome.error);
      return NextResponse.json({ ok: true, verdicts: outcome.verdicts });
    }

    if (body.op === "refresh-areas-preview") {
      const strategy = RefreshStrategySchema.parse(body.strategy);
      const agent = body.agentId
        ? await requireAgent(body.agentId, body.model, body.effort)
        : undefined;
      try {
        const preview = await previewAreaRefresh({
          target: { cwd: project.path, wikiDir },
          strategy,
          agent,
        });
        return NextResponse.json({ ok: true, preview });
      } catch (error) {
        throw new HttpError(
          409,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    if (body.op === "refresh-areas-apply") {
      const strategy = RefreshStrategySchema.parse(body.strategy);
      const names = z.array(NamedNewAreaSchema).parse(body.names);
      const titleIssues = validateAreaNames(
        names.map((area, id) => ({
          id,
          title: area.title,
          purpose: area.purpose,
        })),
      );
      if (titleIssues.length > 0) {
        throw new HttpError(400, titleIssues.join("; "));
      }

      // Recompute immediately before apply. A proposal is a view over live
      // source, not authority supplied by the browser.
      const graph = await buildCoverageGraph({ cwd: project.path, wikiDir });
      const plan = buildAreaRefreshPlan(graph, strategy);
      if (areaRefreshToken(plan) !== body.token) {
        throw new HttpError(
          409,
          "The source or wiki changed after this proposal was built. Preview Refresh Areas again.",
        );
      }
      const result = await applyAreaRefresh({
        wikiDir,
        plan,
        names,
        cwd: project.path,
        selectedAssignments: body.selectedAssignments,
        selectedNewAreas: body.selectedNewAreas,
      });
      // `applyAreaRefresh` already returns the validated, post-write map. The
      // graph and file universe used to validate the token remain unchanged by
      // wiki-only area assignments, so classify that map directly instead of
      // loading the routing map and import graph a second time.
      const coverage = computeCoverage({
        universe: graph.report.files.map((file) => file.path),
        edges: graph.edges,
        map: result.map,
      });
      const updated = await markConsolidated(project.path, result.map.pages.length);
      return NextResponse.json({
        ok: true,
        result: {
          ...result,
          map: undefined,
          beforeUnmapped: plan.beforeUnmapped,
          afterUnmapped: coverage.totals.unmapped,
          coverage: coverage.totals,
          areas: coverage.areas.map((area) => ({
            id: area.overview.id,
            title: area.overview.title,
            documented: area.documented,
            mapped: area.mapped,
            total: area.total,
          })),
        },
        baseline: updated.lastConsolidatedPageCount,
      });
    }

    return jsonError(
      'Expected { op: "apply" | "mark-consolidated" | "refresh-areas-preview" | "refresh-areas-apply" }',
      400,
    );
  });
}
