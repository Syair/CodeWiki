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
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { getCurrentProject, markConsolidated } from "@/lib/projects/registry";
import { loadRoutingMap, writeRoutingMap, type RoutingMap } from "@/lib/wiki/routing-map";
import {
  proposeConsolidation,
  consolidationStatus,
  enrichProposal,
} from "@/lib/wiki/consolidate";
import {
  applyMerge,
  applyReparent,
  type MergeResult,
} from "@/lib/wiki/consolidate-apply";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function currentMap(wikiDir: string): Promise<RoutingMap> {
  return (await loadRoutingMap(wikiDir)) ?? (await writeRoutingMap(wikiDir));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function GET() {
  const cwd = await getTargetCwd();
  const project = await getCurrentProject();
  const map = await currentMap(await getWikiDir(cwd));
  const status = consolidationStatus(map, project?.lastConsolidatedPageCount ?? null);
  const proposal = enrichProposal(proposeConsolidation(map), map);
  return NextResponse.json({ status, proposal });
}

type MergeOp = { keep: string; dissolve: string };
type ReparentOp = { page: string; newParent: string };
type Body =
  | { op: "mark-consolidated" }
  | { op: "apply"; merges?: MergeOp[]; reparents?: ReparentOp[] };

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const cwd = await getTargetCwd();
  const wikiDir = await getWikiDir(cwd);
  const project = await getCurrentProject();
  if (!project) {
    return NextResponse.json({ error: "No current project" }, { status: 409 });
  }

  if (body.op === "mark-consolidated") {
    const map = await currentMap(wikiDir);
    const updated = await markConsolidated(project.path, map.pages.length);
    return NextResponse.json({
      ok: true,
      baseline: updated.lastConsolidatedPageCount,
      lastConsolidatedAt: updated.lastConsolidatedAt,
    });
  }

  if (body.op === "apply") {
    const merged: MergeResult[] = [];
    const reparented: ReparentOp[] = [];
    const failed: { op: string; error: string }[] = [];

    // Merges first — they consume pages a later re-parent might reference.
    for (const m of body.merges ?? []) {
      try {
        merged.push(await applyMerge(wikiDir, m));
      } catch (err) {
        failed.push({ op: `merge ${m.dissolve}→${m.keep}`, error: message(err) });
      }
    }
    for (const r of body.reparents ?? []) {
      try {
        await applyReparent(wikiDir, r);
        reparented.push(r);
      } catch (err) {
        failed.push({ op: `reparent ${r.page}→${r.newParent}`, error: message(err) });
      }
    }

    const map = await currentMap(wikiDir);
    const updated = await markConsolidated(project.path, map.pages.length);
    return NextResponse.json({
      ok: failed.length === 0,
      results: { merged, reparented, failed },
      baseline: updated.lastConsolidatedPageCount,
    });
  }

  return NextResponse.json(
    { error: 'Expected { op: "apply" | "mark-consolidated" }' },
    { status: 400 },
  );
}
