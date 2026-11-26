import { z } from "zod";
import { AgentSelectionFields } from "@/app/api/preamble";
import { runRoute } from "@/app/api/run-route";
import { OperationError } from "@/lib/outcome";
import {
  cancelFeatureUpdate,
  getFeatureUpdate,
  resolveFeatureUpdate,
  startFeatureUpdate,
} from "@/lib/wiki/map-generation/feature-update";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * /api/feature-map/update
 *
 * Starts a Feature update: an Agent judges one Feature whose Map evidence
 * reads Stale against the code as it is now. The body names the Feature,
 * which is judged before an Agent is resolved, so a Feature that does not
 * read Stale is refused with what it reads instead.
 *
 * The run stops at a proposal and writes nothing. The write is
 * `/api/feature-map/update/decision`.
 */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startFeatureUpdate, get: getFeatureUpdate, cancel: cancelFeatureUpdate },
  name: "A Feature update",
  body: z.object({ ...AgentSelectionFields, featureId: z.string().min(1) }),
  input: async ({ featureId, ...selection }, target) => {
    // Started by the person using the web app, for them.
    const authority = "human" as const;
    const resolved = await resolveFeatureUpdate({ cwd: target.cwd, wikiDir: target.wikiDir, authority, featureId });
    if (!resolved.ok) throw new OperationError(resolved.code, resolved.message);
    return {
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      agent: await requireProjectAgent(target, selection),
      authority,
      featureId,
      name: resolved.feature.name,
    };
  },
});
