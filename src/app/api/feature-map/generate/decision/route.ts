import { NextResponse } from "next/server";
import { z } from "zod";
import { UnknownReviewSchema } from "@/lib/wiki/feature-map/unknowns";
import { Approval, decisionRoute } from "../../decision";
import { approveMapProposal, discardMapProposal } from "@/lib/wiki/map-generation/map-run";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { appHandOverStore } from "@/lib/wiki/workspace/hand-over-routing";
import { foreignFeatureCheck } from "@/lib/wiki/workspace/hand-overs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = decisionRoute({
  operation: "generate",
  schema: Approval.extend({
    excluded: z.array(z.string().min(1)).default([]),
    unknownReviews: z.array(UnknownReviewSchema).optional(),
    reviewedSimilar: z.boolean().optional(),
  }),
  discard: discardMapProposal,
  async approve(review, body) {
    const id = await readWikiProjectId(review.wikiDir);
    const projectId = id.kind === "valid" ? id.id : null;
    const result = await approveMapProposal({
      ...review,
      excluded: body.excluded,
      unknownReviews: body.unknownReviews,
      reviewedSimilar: body.reviewedSimilar,
      foreignFeatures: foreignFeatureCheck(),
      crossMember: (workspaceId) => appHandOverStore({ projectId, workspaceId }),
    });
    if (!result.ok) return result;
    return NextResponse.json({
      revision: result.revision,
      changed: result.changed,
      features: result.map.features.length,
      added: Object.keys(result.minted.features).length,
      captured: result.captured,
      handOversStored: result.crossMemberProblem ? 0 : result.crossMember.length,
      ...(result.crossMemberProblem ? { handOverProblem: result.crossMemberProblem } : {}),
    });
  },
});
