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
import { markConsolidated, readConsolidationMarker } from "@/lib/wiki/consolidation/consolidation-marker";
import {
  loadOrBuildRoutingMap,
  loadOrBuildRoutingMapReadOnly,
} from "@/lib/wiki/store/routing-map";
import {
  proposeConsolidation,
  consolidationStatus,
  enrichProposal,
} from "@/lib/wiki/consolidation/consolidate";
import {
  applyConsolidation,
  type MergeOp,
  type ReparentOp,
} from "@/lib/wiki/consolidation/consolidate-apply";
import { reviewConsolidation } from "@/lib/wiki/consolidation/consolidate-decisions";
import { DECISION_PROVIDERS } from "@/lib/decisions/catalog";
import { readDecisionSettings } from "@/lib/decisions/store";
import { getProviderCredentialStatus } from "@/lib/credentials/store";
import { judgeConsolidation } from "@/lib/wiki/consolidation/consolidate-judge";
import { handle, HttpError, jsonError, parseJson } from "@/app/api/http-errors";
import { requireAgent, requireProjectTarget } from "@/app/api/preamble";
import type { AreaRefreshStrategy } from "@/lib/wiki/consolidation/refresh-areas";
import {
  previewAreaRefresh,
  type NamedNewArea,
} from "@/lib/wiki/consolidation/refresh-areas-service";
import { commitAreaRefresh } from "@/lib/wiki/consolidation/refresh-areas-apply";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const { wikiDir, project } = await requireProjectTarget();
    // Read-only seam, not load-or-build: a safe method must not `mkdir` a
    // `.codewiki/` into a repo whose wiki was never generated just because
    // someone opened the Consolidate tab. Going through the named seam also
    // fingerprint-checks the persisted map, so an out-of-date index.json is
    // rebuilt in memory rather than served because the file happens to exist.
    const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
    const marker = project ? await readConsolidationMarker(project.path) : null;
    const status = consolidationStatus(map, marker?.pageCount ?? null);
    const proposal = enrichProposal(proposeConsolidation(map), map);
    const settings = await readDecisionSettings();
    const provider = DECISION_PROVIDERS.find((item) => item.id === settings.provider)!;
    const mode = settings.tasks.consolidation;
    const available = mode !== "off" && (await getProviderCredentialStatus(provider.id)).configured;
    return NextResponse.json({ status, proposal, decisionReview: { enabled: mode !== "off", mode: mode === "off" ? "shadow" : mode, available } });
  });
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
    const target = await requireProjectTarget();
    const { wikiDir, project } = target;

    if (body.op === "mark-consolidated") {
      const map = await loadOrBuildRoutingMap(wikiDir);
      const updated = await markConsolidated(project.path, map.pages.length);
      return NextResponse.json({
        ok: true,
        baseline: updated.pageCount,
        lastConsolidatedAt: updated.at,
      });
    }

    if (body.op === "apply") {
      // The ordering invariant (merges before reparents) and partial-failure
      // accounting live in the domain (applyConsolidation), not this handler.
      const results = await applyConsolidation(
        wikiDir,
        { merges: body.merges ?? [], reparents: body.reparents ?? [] },
        // The person who reviewed and chose these ops (ADR-0059).
        { cwd: project.path, authority: "human" },
      );
      const map = await loadOrBuildRoutingMap(wikiDir);
      const updated = await markConsolidated(project.path, map.pages.length);
      return NextResponse.json({
        ok: results.failed.length === 0,
        results,
        baseline: updated.pageCount,
      });
    }

    if (body.op === "judge") {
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
          agent: await requireAgent(target, body),
          cwd: project.path,
          signal: req.signal,
        }),
      });
      if (!outcome.ok) throw new HttpError(502, outcome.error);
      return NextResponse.json({ ok: true, verdicts: outcome.verdicts, decision: outcome.decision });
    }

    if (body.op === "refresh-areas-preview") {
      const strategy = RefreshStrategySchema.parse(body.strategy);
      const agent = body.agentId
        ? await requireAgent(target, body)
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
      // Name validation, the live-source recheck against the reviewed token,
      // the write, and the Coverage it produces are all one operation
      // (COD-173); this maps its outcomes onto status codes.
      const committed = await commitAreaRefresh({
        cwd: project.path,
        wikiDir,
        strategy: RefreshStrategySchema.parse(body.strategy),
        token: body.token,
        names: z.array(NamedNewAreaSchema).parse(body.names),
        selectedAssignments: body.selectedAssignments,
        selectedNewAreas: body.selectedNewAreas,
      });
      if (!committed.ok) {
        // A stale proposal and a refused Page both wrote nothing, and each
        // message says what to do next.
        throw committed.reason === "invalid-names"
          ? new HttpError(400, committed.issues.join("; "))
          : new HttpError(409, committed.message);
      }
      const updated = await markConsolidated(project.path, committed.pageCount);
      return NextResponse.json({
        ok: true,
        result: {
          ...committed.applied,
          beforeUnmapped: committed.beforeUnmapped,
          afterUnmapped: committed.afterUnmapped,
          coverage: committed.coverage,
          areas: committed.areas,
        },
        baseline: updated.pageCount,
      });
    }

    return jsonError(
      'Expected { op: "apply" | "mark-consolidated" | "refresh-areas-preview" | "refresh-areas-apply" }',
      400,
    );
  });
}
