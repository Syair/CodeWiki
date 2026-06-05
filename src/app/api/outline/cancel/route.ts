import { NextResponse } from "next/server";
import { getTargetCwd } from "@/lib/wiki/target";
import {
  getAbortController,
  getState,
  killAllChildren,
  patchBatchPage,
  resetState,
  setError,
  transitionPhase,
} from "@/lib/wiki/outline-state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/outline/cancel
 *
 * Hard cancel for the in-flight outline run. Behaviour depends on phase:
 *
 *   - surveying / outlining: abort the agent, reset state to idle. The user
 *     can start fresh.
 *   - review: nothing to cancel (no work in flight) — reset state to idle so
 *     the draft is dropped. Equivalent to "dismiss the proposal."
 *   - batching: abort in-flight + drop queued (per ADR-0011); transition to
 *     summary so the user sees a partial result. Already-written pages stay
 *     on disk (generation is not transactional).
 *   - summary / error / idle: no-op.
 */
export async function POST() {
  const cwd = await getTargetCwd();
  const state = getState(cwd);

  switch (state.phase) {
    case "surveying":
    case "outlining": {
      const controller = getAbortController(cwd);
      controller?.abort();
      killAllChildren(cwd);
      setError(cwd, "Cancelled");
      return NextResponse.json(getState(cwd));
    }
    case "review": {
      // No background work; just discard the draft.
      resetState(cwd);
      return NextResponse.json(getState(cwd));
    }
    case "batching": {
      const controller = getAbortController(cwd);
      controller?.abort();
      killAllChildren(cwd);
      const s = getState(cwd);
      for (const p of s.batch) {
        if (p.status === "queued" || p.status === "running") {
          patchBatchPage(cwd, p.id, {
            status: "failed",
            error: "Cancelled by user",
            finishedAt: new Date().toISOString(),
          });
        }
      }
      // runBatch will see the abort and self-transition to summary, but if
      // it hasn't yet, force the move so the UI updates immediately.
      transitionPhase(cwd, "summary", ["batching"]);
      return NextResponse.json(getState(cwd));
    }
    default:
      return NextResponse.json(state);
  }
}
