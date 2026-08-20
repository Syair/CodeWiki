import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseJson, requireProjectTarget } from "@/app/api/http";
import {
  inspectCoverageCampaign,
  prepareCoverageCampaignResume,
  confirmCoverageCampaignResume,
  launchCoverageCampaign,
  stopCoverageCampaignExecution,
  type CoverageCampaignSupervisorError,
} from "@/lib/wiki/coverage-campaign-supervisor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CampaignLaunchSchema = z.object({
  agentId: z.string().trim().min(1),
  model: z.string().trim().optional(),
  effort: z.string().trim().optional(),
  agentCalls: z.number().int().positive(),
  estimatedTokens: z.number().int().positive(),
  elapsedMinutes: z.number().int().positive(),
  queueStock: z.number().int().positive().optional(),
  scoutBudget: z.number().int().positive().optional(),
  pageBudget: z.number().int().positive().optional(),
});
const CampaignResumeSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("prepare-resume"), campaignId: z.string().min(1) }),
  z.object({ op: z.literal("confirm-resume"), campaignId: z.string().min(1), resumeToken: z.string().length(64) }),
]);

function supervisorError(error: CoverageCampaignSupervisorError): HttpError {
  const status = error.code === "bad-request" ? 400 : error.code === "conflict" ? 409 : 500;
  return new HttpError(status, error.message);
}

/** Read the live durable Coverage campaign for the selected project. */
export async function GET() {
  return handle(async () => {
    const { cwd, wikiDir } = await requireProjectTarget();
    const campaign = await inspectCoverageCampaign({ cwd, wikiDir });
    return NextResponse.json({ campaign }, { headers: { "Cache-Control": "no-store" } });
  });
}

/** Start one durable campaign; the first Planning batch remains review-gated. */
export async function POST(req: Request) {
  return handle(async () => {
    const body = CampaignLaunchSchema.parse(await parseJson<unknown>(req));
    const { cwd, wikiDir } = await requireProjectTarget();
    try {
      const campaign = await launchCoverageCampaign({
        cwd,
        wikiDir,
        agentId: body.agentId,
        model: body.model,
        effort: body.effort,
        envelope: {
          agentCalls: body.agentCalls,
          estimatedTokens: body.estimatedTokens,
          elapsedMs: body.elapsedMinutes * 60_000,
        },
        queueStock: body.queueStock,
        scoutBudget: body.scoutBudget,
        pageBudget: body.pageBudget,
      });
      return NextResponse.json({ campaign }, { status: 201, headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof Error && error.name === "CoverageCampaignSupervisorError") {
        throw supervisorError(error as CoverageCampaignSupervisorError);
      }
      throw error;
    }
  });
}

/** Prepare or confirm an explicit Resume of the same stopped campaign. */
export async function PATCH(req: Request) {
  return handle(async () => {
    const action = CampaignResumeSchema.parse(await parseJson<unknown>(req));
    const { cwd, wikiDir } = await requireProjectTarget();
    try {
      if (action.op === "prepare-resume") {
        const prepared = await prepareCoverageCampaignResume({ cwd, wikiDir, campaignId: action.campaignId });
        return NextResponse.json(
          { campaign: prepared.campaign, preview: prepared.preview, resumeToken: prepared.preview.resumeToken },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const campaign = await confirmCoverageCampaignResume({
        cwd,
        wikiDir,
        campaignId: action.campaignId,
        resumeToken: action.resumeToken,
      });
      return NextResponse.json({ campaign }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof Error && error.name === "CoverageCampaignSupervisorError") {
        throw supervisorError(error as CoverageCampaignSupervisorError);
      }
      throw error;
    }
  });
}
/** Stop the active campaign before cancelling any in-flight Planning work. */
export async function DELETE() {
  return handle(async () => {
    const { cwd, wikiDir } = await requireProjectTarget();
    const campaign = await stopCoverageCampaignExecution({ cwd, wikiDir, reason: "cancelled" });
    return NextResponse.json({ campaign }, { headers: { "Cache-Control": "no-store" } });
  });
}
