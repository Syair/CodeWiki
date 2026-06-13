/**
 * Monday catch-up surface (ADR-0012).
 *
 *   GET  → compute the delta from the user's baseline (lastReviewedSha, or the
 *          modal generated_at_sha on first run) to HEAD.
 *   POST {op:"mark-reviewed"} → advance the baseline to the current HEAD.
 *
 * Baseline *selection* lives here; the engine (computeCatchup) stays pure.
 */

import { NextResponse } from "next/server";
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { getTargetCwd } from "@/lib/wiki/target";
import { getCurrentProject, markReviewed } from "@/lib/projects/registry";
import { loadCatchup } from "@/lib/catchup/load";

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

export async function GET() {
  const cwd = await getTargetCwd();
  return NextResponse.json(await loadCatchup(cwd));
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    (body as { op?: unknown }).op !== "mark-reviewed"
  ) {
    return NextResponse.json(
      { error: 'Expected { op: "mark-reviewed" }' },
      { status: 400 },
    );
  }

  const cwd = await getTargetCwd();
  const project = await getCurrentProject();
  if (!project) {
    return NextResponse.json(
      { error: "No current project to mark reviewed" },
      { status: 409 },
    );
  }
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
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
