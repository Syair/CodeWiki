import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import { approveMapProposal, discardMapProposal } from "@/lib/wiki/map-generation/map-run";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { appHandOverStore } from "@/lib/wiki/workspace/hand-over-routing";
import { foreignFeatureCheck } from "@/lib/wiki/workspace/hand-overs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("approve"),
    runId: z.string().min(1),
    /** The map revision the reviewer was shown. */
    revision: z.string().min(1),
    /** The items of the diff the reviewer declined. */
    excluded: z.array(z.string().min(1)).default([]),
  }),
  z.object({ decision: z.literal("discard"), runId: z.string().min(1) }),
]);

/** A refusal of the write as the status its class has on every route. */
const STATUS: Record<string, FailureOutcome> = {
  forbidden: "forbidden",
  busy: "busy",
  "no-proposal": "not-found",
};

/**
 * POST /api/feature-map/generate/decision
 *
 * What the reviewer decided about the proposal a generation run rests on.
 * `approve` writes it through the Map integrator, on the project the request
 * names and against the map revision the proposal was built from, which the
 * body names as the reviewer saw it. `discard` drops it. Neither calls an Agent.
 *
 * The body names the run, never the proposal: what is written is the
 * proposal the server holds, so nothing a browser sends becomes a Feature.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    if (body.decision === "discard") {
      return NextResponse.json({ discarded: discardMapProposal(cwd, body.runId) });
    }
    const id = await readWikiProjectId(wikiDir);
    const projectId = id.kind === "valid" ? id.id : null;
    const result = await approveMapProposal({
      cwd,
      wikiDir,
      // The person who approved the proposal in the web app.
      authority: "human",
      runId: body.runId,
      seenRevision: body.revision,
      excluded: body.excluded,
      // The app reads the registry, so a hand-over to another project's Feature is checked against that map.
      foreignFeatures: foreignFeatureCheck(),
      // ...and stored in the Workspace that holds both projects: the one the run was started from, when it does.
      crossMember: (workspaceId) => appHandOverStore({ projectId, workspaceId }),
    });
    if (!result.ok) return jsonError(result.message, HTTP_STATUS[STATUS[result.code] ?? "conflict"]);
    return NextResponse.json({
      revision: result.revision,
      changed: result.changed,
      features: result.map.features.length,
      added: Object.keys(result.minted.features).length,
      captured: result.captured,
      handOversStored: result.crossMemberProblem ? 0 : result.crossMember.length,
      ...(result.crossMemberProblem ? { handOverProblem: result.crossMemberProblem } : {}),
    });
  }, "api/feature-map/generate/decision");
}
