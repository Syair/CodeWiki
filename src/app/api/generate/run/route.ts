import { NextResponse } from "next/server";
import { resolveGenerationTarget } from "@/app/api/generate/target";
import { handle, HttpError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { cancelGenRun, getGenRun, startGenRun } from "@/lib/wiki/generation/gen-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Start a generation the browser can walk away from (COD-195). The run's abort
 * signal belongs to the store rather than to this request, so returning here
 * does not stop the agent; `DELETE` is what does.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { agent, cwd, wikiDir, target, authority, confirmation } =
      await resolveGenerationTarget(req);
    const started = startGenRun({
      agent,
      cwd,
      wikiDir,
      target,
      authority,
      ...(confirmation ? { confirmation } : {}),
    });
    if (!started.ok) {
      throw new HttpError(409, "A page generation run is already in progress");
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
    return NextResponse.json({ run: getGenRun(cwd) });
  });
}

/** Explicit cancellation replaces accidental request-disconnect cancellation. */
export async function DELETE(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget({
      cwd: url.searchParams.get("cwd") ?? undefined,
    });
    return NextResponse.json({ run: cancelGenRun(cwd) });
  });
}
