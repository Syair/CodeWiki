import { NextResponse } from "next/server";
import {
  cancelCategorizeRun,
  getCategorizeRun,
  startCategorizeRun,
} from "@/lib/wiki/categories/categorize-run-store";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { requireAgent, requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  model?: string;
  effort?: string;
  /** Target codebase. Must name a registered project when supplied. */
  cwd?: string;
};

/**
 * POST /api/categorize
 *
 * Starts `runCategorization` — the same operation `pnpm categorize` runs,
 * including its git precondition and the role migration that has to precede
 * the Agent (COD-173) — as a process-owned run and returns immediately. The
 * operation writes Pages and the derived Routing map directly to the selected
 * project's wiki; git remains the undo.
 *
 * The run outlives this request, so navigating away no longer discards it: the
 * control polls GET below and reattaches. The old synchronous response is gone
 * because there was nowhere to put a result the caller might never collect.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }

    const target = await requireProjectTarget({ cwd: body.cwd });
    const agent = await requireAgent(target, body);
    const { cwd, wikiDir } = target;

    // Started by the person using the web app, for them (ADR-0059).
    const started = startCategorizeRun({ cwd, wikiDir, agent, authority: "human" });
    if (!started.ok) {
      throw new HttpError(409, "A categorization run is already in progress");
    }
    return NextResponse.json(started.snapshot, { status: 202 });
  });
}

/** Latest process-owned run for this project; survives navigation and reloads. */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget({
      cwd: url.searchParams.get("cwd") ?? undefined,
    });
    return NextResponse.json({ run: getCategorizeRun(cwd) });
  });
}

/**
 * Cancels the Agent rollup. The apply phase takes no signal, so this either
 * stops the run before it writes or lets a started write finish.
 */
export async function DELETE(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget({
      cwd: url.searchParams.get("cwd") ?? undefined,
    });
    return NextResponse.json({ run: cancelCategorizeRun(cwd) });
  });
}
