import { describe, expect, it } from "vitest";
import { handoffIdentity } from "./merge-plan";
import { aggregateProposalEvidence } from "./proposal-evidence";
import { ROUTING_MAP_VERSION } from "@/lib/wiki/store/routing-map";

describe("aggregateProposalEvidence", () => {
  it("keeps same-key Handoff evidence isolated by kind", () => {
    const evidence = aggregateProposalEvidence({
      sourceCandidateIds: [],
      sourceHandoffKeys: [handoffIdentity("http", "orders.created")],
      scouts: [],
      joinableHandoffs: [
        {
          kind: "http",
          key: "orders.created",
          emitters: ["area:a"],
          consumers: ["area:b"],
        },
        {
          kind: "event",
          key: "orders.created",
          emitters: ["area:c"],
          consumers: ["area:d"],
        },
      ],
      title: "Order creation",
      candidateReferences: [],
      map: { version: ROUTING_MAP_VERSION, pages: [], byFile: {}, bySymbol: {} },
    });

    expect(evidence.handoffs).toEqual([
      {
        kind: "http",
        key: "orders.created",
        emitters: ["area:a"],
        consumers: ["area:b"],
      },
    ]);
  });
});
