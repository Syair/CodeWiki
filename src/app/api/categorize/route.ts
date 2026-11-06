import { z } from "zod";
import {
  cancelCategorizeRun,
  getCategorizeRun,
  startCategorizeRun,
} from "@/lib/wiki/categories/categorize-run-store";
import { AgentSelectionFields } from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import { runRoute } from "@/app/api/run-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * /api/categorize
 *
 * Starts `runCategorization` — the same operation `pnpm categorize` runs,
 * including its git precondition and the role migration that has to precede
 * the Agent (COD-173) — as a process-owned run and returns immediately. The
 * operation writes Pages and the derived Routing map directly to the selected
 * project's wiki; git remains the undo.
 *
 * The run outlives the request, so navigating away does not discard it: the
 * control polls GET and reattaches. DELETE cancels the Agent rollup; the
 * apply phase takes no signal, so it either stops the run before it writes or
 * lets a started write finish.
 */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startCategorizeRun, get: getCategorizeRun, cancel: cancelCategorizeRun },
  name: "A categorization run",
  body: z.object(AgentSelectionFields),
  input: async (body, target) => ({
    cwd: target.cwd,
    wikiDir: target.wikiDir,
    agent: await requireProjectAgent(target, body),
    // Started by the person using the web app, for them (ADR-0059).
    authority: "human" as const,
  }),
});
