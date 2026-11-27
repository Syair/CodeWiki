/**
 * Consolidation surface.
 *
 *   GET  → accumulation status (is it "due"?) + the enriched proposal
 *          (merge / re-parent candidates resolved to page refs).
 *   POST {op:"apply", merges, reparents} → apply the approved ops and advance
 *          the marker.
 *   POST {op:"mark-consolidated"} → dismiss: advance the marker without applying.
 *   POST {op:"judge"} → an Agent's (or the decision provider's) verdicts.
 *   POST {op:"refresh-areas-preview" | "refresh-areas-apply"} → Refresh Areas.
 *
 * Detection/apply engines stay pure/unit-tested in `consolidate*.ts`, and the
 * marker each write advances is the operations' (`consolidation-ops.ts`); this
 * route parses, calls, and answers. Applies are NOT auto-committed to git —
 * the user (or their agent) commits, keeping "git is the undo" explicit.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { readConsolidationMarker } from "@/lib/wiki/consolidation/consolidation-marker";
import { withMergeStateCharts } from "@/lib/wiki/consolidation/merge-charts";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";
import {
  proposeConsolidation,
  consolidationStatus,
  enrichProposal,
} from "@/lib/wiki/consolidation/consolidate";
import {
  consolidationReviewStatus,
  reviewConsolidation,
} from "@/lib/wiki/consolidation/consolidate-decisions";
import { readDecisionSettings } from "@/lib/decisions/store";
import { judgeConsolidation } from "@/lib/wiki/consolidation/consolidate-judge";
import {
  previewAreaRefresh,
  type NamedNewArea,
} from "@/lib/wiki/consolidation/refresh-areas-service";
import { AREA_REFRESH_STRATEGIES } from "@/lib/wiki/consolidation/refresh-areas";
import type { Same } from "@/lib/wiki/operations/wire-schemas";
import {
  applyConsolidationOp,
  commitAreaRefreshOp,
  markConsolidatedOp,
} from "@/lib/wiki/operations/consolidation-ops";
import type {
  AreaRefreshApplyResult,
  AreaRefreshPreviewResult,
  ConsolidationApplyResult,
  ConsolidationJudgeResult,
  ConsolidationView,
  MarkConsolidatedResult,
} from "@/lib/wiki/consolidation/consolidate-wire";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import {
  DefaultAgentSelectionFields,
  requireProjectTarget,
} from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const { cwd, wikiDir } = await requireProjectTarget(req);
    // Read-only seam, not load-or-build: a safe method must not `mkdir` a
    // `.codewiki/` into a repo whose wiki was never generated just because
    // someone opened the Consolidate tab. Going through the named seam also
    // fingerprint-checks the persisted map, so an out-of-date index.json is
    // rebuilt in memory rather than served because the file happens to exist.
    const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
    const marker = await readConsolidationMarker(cwd);
    const status = consolidationStatus(map, marker?.pageCount ?? null);
    // Each merge with the State charts it would move, read against the Pages
    // on disk, so a merge the apply would refuse is shown as one.
    const proposal = await withMergeStateCharts(wikiDir, enrichProposal(proposeConsolidation(map), map));
    const decisionReview = await consolidationReviewStatus(await readDecisionSettings());
    return NextResponse.json({ status, proposal, decisionReview } satisfies ConsolidationView);
  });
}

const RefreshStrategySchema = z.enum(AREA_REFRESH_STRATEGIES);
const NamedNewAreaSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1).max(80),
  purpose: z.string().min(1),
  files: z.array(z.string().min(1)),
});
true satisfies Same<z.infer<typeof NamedNewAreaSchema>, NamedNewArea>;

const BodySchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("mark-consolidated") }),
  z.object({
    op: z.literal("apply"),
    merges: z.array(z.object({ keep: z.string().min(1), dissolve: z.string().min(1) })).default([]),
    reparents: z.array(z.object({ page: z.string().min(1), newParent: z.string().min(1) })).default([]),
  }),
  z.object({ op: z.literal("judge"), ...DefaultAgentSelectionFields }),
  z.object({
    op: z.literal("refresh-areas-preview"),
    strategy: RefreshStrategySchema,
    // Optional: boundaries are mechanical, and an Agent only names a new Area.
    ...DefaultAgentSelectionFields,
  }),
  z.object({
    op: z.literal("refresh-areas-apply"),
    strategy: RefreshStrategySchema,
    token: z.string().min(1),
    names: z.array(NamedNewAreaSchema),
    selectedAssignments: z.array(z.string()).optional(),
    selectedNewAreas: z.array(z.string()).optional(),
  }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, BodySchema);
    const target = await requireProjectTarget(req);
    const { cwd, wikiDir } = target;

    switch (body.op) {
      case "mark-consolidated": {
        const marker = await markConsolidatedOp(target);
        return NextResponse.json({
          ok: true,
          baseline: marker.pageCount,
          lastConsolidatedAt: marker.at,
        } satisfies MarkConsolidatedResult);
      }

      case "apply": {
        const { results, marker } = await applyConsolidationOp(
          target,
          { merges: body.merges, reparents: body.reparents },
          // The person who reviewed and chose these ops.
          "human",
        );
        return NextResponse.json({
          ok: results.failed.length === 0,
          results,
          baseline: marker.pageCount,
        } satisfies ConsolidationApplyResult);
      }

      case "judge": {
        // Recompute from the live map rather than trusting a browser-supplied
        // proposal (the refresh-areas principle: a proposal is a view over live
        // state). Verdicts carry the *move* they judged — subject and
        // destination — so the client joins them to whatever rows it is showing
        // and a candidate the recompute changed stays unjudged. Keyed on the
        // subject alone this silently mis-joined: a verdict about "file P under
        // X" landed on a row proposing "file P under Y".
        const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
        const proposal = enrichProposal(proposeConsolidation(map), map);
        const outcome = await reviewConsolidation({
          proposal,
          signal: req.signal,
          fallback: async () => judgeConsolidation({
            proposal,
            agent: await requireProjectAgent(target, body),
            cwd,
            signal: req.signal,
          }),
        });
        if (!outcome.ok) throw new HttpError(502, outcome.error);
        return NextResponse.json({
          ok: true,
          verdicts: outcome.verdicts,
          decision: outcome.decision,
        } satisfies ConsolidationJudgeResult);
      }

      case "refresh-areas-preview": {
        // A preview that cannot be named is the preview's own refusal; any
        // other failure is a fault, answered as one.
        const preview = await previewAreaRefresh({
          target: { cwd, wikiDir },
          strategy: body.strategy,
          agent: body.agentId ? await requireProjectAgent(target, body) : undefined,
        });
        return NextResponse.json({ ok: true, preview } satisfies AreaRefreshPreviewResult);
      }

      case "refresh-areas-apply": {
        // Name validation, the live-source recheck against the reviewed token,
        // the write, the Coverage it produces and the marker are all one
        // operation (COD-173); its refusals carry their own status.
        const committed = await commitAreaRefreshOp(target, {
          strategy: body.strategy,
          token: body.token,
          names: body.names,
          selectedAssignments: body.selectedAssignments,
          selectedNewAreas: body.selectedNewAreas,
          // The person who reviewed this proposal in the web app.
          authority: "human",
        });
        return NextResponse.json({
          ok: true,
          result: {
            ...committed.applied,
            beforeUnmapped: committed.beforeUnmapped,
            afterUnmapped: committed.afterUnmapped,
            coverage: committed.coverage,
            areas: committed.areas,
          },
          baseline: committed.marker.pageCount,
        } satisfies AreaRefreshApplyResult);
      }
    }
  });
}
