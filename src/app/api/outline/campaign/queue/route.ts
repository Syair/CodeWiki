import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseJson, requireProjectTarget } from "@/app/api/http";
import {
  approveCampaignProposal,
  CoverageCampaignProposalError,
  declineCampaignProposal,
  inspectCampaignProposalQueue,
  refreshCampaignProposalQueue,
} from "@/lib/wiki/coverage-campaign-proposals";
import {
  incrementCoverageCampaignStaleRequeued,
  readCoverageCampaign,
  resumeCoverageCampaignForApproval,
} from "@/lib/wiki/coverage-campaign-store";
import {
  inspectCoverageCampaign,
  wakeCoverageCampaignSupervisor,
} from "@/lib/wiki/coverage-campaign-supervisor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Action = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("approve"),
    campaignId: z.string().min(1),
    proposalId: z.string().min(1),
    reviewHash: z.string().length(64),
  }),
  z.object({
    op: z.literal("decline"),
    campaignId: z.string().min(1),
    proposalId: z.string().min(1),
    reviewHash: z.string().length(64),
    reason: z.enum(["duplicate", "defer", "not-useful"]),
    matchedPageId: z.string().min(1).optional(),
  }),
]);

function proposalError(error: CoverageCampaignProposalError): HttpError {
  const status =
    error.code === "bad-request"
      ? 400
      : error.code === "not-found"
        ? 404
        : error.code === "conflict"
          ? 409
          : 500;
  return new HttpError(status, error.message);
}

async function liveQueue(cwd: string, wikiDir: string) {
  const campaign = await inspectCoverageCampaign({ cwd, wikiDir });
  if (!campaign || (campaign.status !== "running" && campaign.status !== "waiting-review")) {
    return { campaign, queue: await inspectCampaignProposalQueue({ cwd, wikiDir }) };
  }
  const queue = await refreshCampaignProposalQueue({ cwd, wikiDir, campaignId: campaign.id });
  if (queue.staleRequeued > 0) {
    await incrementCoverageCampaignStaleRequeued(wikiDir, queue.staleRequeued, Date.now(), campaign.id);
  }
  return {
    campaign: await readCoverageCampaign(wikiDir),
    queue,
  };
}

export async function GET() {
  return handle(async () => {
    const { cwd, wikiDir } = await requireProjectTarget();
    const result = await liveQueue(cwd, wikiDir);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  });
}

export async function POST(req: Request) {
  return handle(async () => {
    const action = Action.parse(await parseJson<unknown>(req));
    const { cwd, wikiDir } = await requireProjectTarget();
    try {
      const item = action.op === "approve"
        ? await approveCampaignProposal({ cwd, wikiDir, ...action })
        : await declineCampaignProposal({ cwd, wikiDir, ...action });
      if (action.op === "approve") {
        await resumeCoverageCampaignForApproval(wikiDir, Date.now(), action.campaignId);
      }
      await wakeCoverageCampaignSupervisor(wikiDir);
      const result = await liveQueue(cwd, wikiDir);
      return NextResponse.json({ ...result, changed: item ?? action.op }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof CoverageCampaignProposalError) throw proposalError(error);
      throw error;
    }
  });
}
