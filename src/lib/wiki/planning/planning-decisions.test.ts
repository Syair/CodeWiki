import { describe, expect, it } from "vitest";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import {
  decisionIsActive,
  makePlanningDecision,
  prunePlanningDecisions,
} from "./planning-decisions";

const map = buildRoutingMap([
  {
    id: "PAGE-1",
    slug: "existing",
    title: "Existing",
    type: "flow",
    purpose: "Explains the existing behavior.",
    parent: null,
    provenance: "outline",
    referencePaths: ["src/a.ts"],
  },
]);
const proposal = {
  title: "New behavior",
  type: "flow" as const,
  evidence: {
    sourceSliceIds: ["area:a"],
    targetFiles: ["src/a.ts"],
    nearbyPageIds: ["PAGE-1"],
    areaIds: ["AREA-1"],
    handoffs: [],
    evidenceHash: "evidence-v1",
    noveltyMatches: [],
  },
};

describe("Planning decision lifetime", () => {
  it("keeps duplicate decisions only while the matched Page exists", () => {
    const decision = makePlanningDecision({
      proposal,
      reason: "duplicate",
      matchedPageId: "PAGE-1",
    });
    expect(decisionIsActive(decision, proposal, map)).toBe(true);
    expect(prunePlanningDecisions([decision], buildRoutingMap([]))).toEqual([]);
  });

  it("expires defer when relevant evidence changes", () => {
    const decision = makePlanningDecision({ proposal, reason: "defer" });
    expect(decisionIsActive(decision, proposal, map)).toBe(true);
    expect(
      decisionIsActive(
        decision,
        { ...proposal, evidence: { ...proposal.evidence, evidenceHash: "evidence-v2" } },
        map,
      ),
    ).toBe(false);
  });

  it("keeps not-useful active independent of evidence changes", () => {
    const decision = makePlanningDecision({ proposal, reason: "not-useful" });
    expect(
      decisionIsActive(
        decision,
        { ...proposal, evidence: { ...proposal.evidence, evidenceHash: "evidence-v2" } },
        map,
      ),
    ).toBe(true);
  });
});
