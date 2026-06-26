/**
 * Monday catch-up surface (ADR-0012) + review queue actions (ADR-0021).
 *
 *   GET  → compute the delta from the user's baseline (lastReviewedSha, or the
 *          modal generated_at_sha on first run) to HEAD, plus the review queue.
 *   POST {op:"mark-reviewed"}      → advance the baseline to HEAD; clears the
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
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import {
  getCurrentProject,
  markReviewed,
  markPageReviewed,
} from "@/lib/projects/registry";
import { loadCatchup } from "@/lib/catchup/load";
import { inspectDiscard, applyDiscard } from "@/lib/wiki/discard";

const exec = promisify(execCb);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function headSha(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git rev-parse --short HEAD", {
      cwd,
      timeout: 10_000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

type Body =
  | { op: "mark-reviewed" }
  | { op: "accept"; pageId?: unknown }
  | { op: "discard"; pageId?: unknown; force?: unknown };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function GET() {
  const cwd = await getTargetCwd();
  return NextResponse.json(await loadCatchup(cwd, await getWikiDir(cwd)));
}

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || !("op" in body)) {
    return NextResponse.json({ error: "Missing op" }, { status: 400 });
  }

  const cwd = await getTargetCwd();
  const wikiDir = await getWikiDir(cwd);
  const project = await getCurrentProject();
  if (!project) {
    return NextResponse.json(
      { error: "No current project" },
      { status: 409 },
    );
  }

  if (body.op === "mark-reviewed") {
    const sha = await headSha(cwd);
    if (!sha) {
      return NextResponse.json(
        { error: "Cannot mark reviewed: no git HEAD in the target project" },
        { status: 409 },
      );
    }
    try {
      const updated = await markReviewed(project.path, sha);
      return NextResponse.json({
        ok: true,
        lastReviewedSha: updated.lastReviewedSha,
        lastReviewedAt: updated.lastReviewedAt,
      });
    } catch (err) {
      console.error("[api/catchup] mark-reviewed failed:", err);
      return NextResponse.json({ error: message(err) }, { status: 500 });
    }
  }

  if (body.op === "accept") {
    if (typeof body.pageId !== "string" || !body.pageId) {
      return NextResponse.json(
        { error: "accept requires a pageId" },
        { status: 400 },
      );
    }
    try {
      await markPageReviewed(project.path, body.pageId);
      return NextResponse.json({ ok: true });
    } catch (err) {
      console.error("[api/catchup] accept failed:", err);
      return NextResponse.json({ error: message(err) }, { status: 500 });
    }
  }

  if (body.op === "discard") {
    if (typeof body.pageId !== "string" || !body.pageId) {
      return NextResponse.json(
        { error: "discard requires a pageId" },
        { status: 400 },
      );
    }
    try {
      const inspection = await inspectDiscard(wikiDir, body.pageId);
      if (!inspection.found) {
        return NextResponse.json(
          { error: "Page not found (already gone?)" },
          { status: 404 },
        );
      }
      // Warn before breaking inbound links — proceed only with explicit force.
      if (inspection.inboundTitles.length > 0 && body.force !== true) {
        return NextResponse.json({
          ok: false,
          needsConfirm: true,
          inboundTitles: inspection.inboundTitles,
          childCount: inspection.childCount,
        });
      }
      const result = await applyDiscard(wikiDir, body.pageId);
      return NextResponse.json({ ok: true, ...result });
    } catch (err) {
      console.error("[api/catchup] discard failed:", err);
      return NextResponse.json({ error: message(err) }, { status: 500 });
    }
  }

  return NextResponse.json(
    { error: 'Expected { op: "mark-reviewed" | "accept" | "discard" }' },
    { status: 400 },
  );
}
