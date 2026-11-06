import { z } from "zod";
import { AgentSelectionFields, PageSlugSchema } from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import { runRoute } from "@/app/api/run-route";
import {
  cancelRefreshRun,
  getRefreshRun,
  startRefreshRun,
} from "@/lib/wiki/refresh/refresh-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Sanity bound, not a policy limit. Every slug costs an agent generation, and
 * this body is caller-supplied, so an unbounded list is an unbounded run. The
 * legitimate caller is the drift dashboard's "refresh all stale", which sends
 * one slug per stale Page — so the bound has to sit far above a real wiki's
 * page count (this repo's own is in the low hundreds) or it would break that
 * flow. Anything past it is a malformed or hostile request, not a large wiki.
 */
const MAX_SLUGS = 500;

/** The Drift dashboard's batch refresh, a process-owned run (COD-196). */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startRefreshRun, get: getRefreshRun, cancel: cancelRefreshRun },
  name: "A Page refresh run",
  body: z.object({
    slugs: z
      .array(PageSlugSchema)
      .min(1)
      .max(MAX_SLUGS, `At most ${MAX_SLUGS} Pages can be refreshed in one run`),
    ...AgentSelectionFields,
  }),
  input: async (body, target) => ({
    slugs: body.slugs,
    agent: await requireProjectAgent(target, body),
    cwd: target.cwd,
    wikiDir: target.wikiDir,
    // The web app acts for the person using it (ADR-0059).
    authority: "human" as const,
  }),
});
