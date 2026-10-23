/**
 * One contract, two lanes (COD-169).
 *
 * Every assertion here runs against both `foreground` and `speculative`,
 * because the point of the spine is that the two lanes have no undeclared
 * differences. The one declared difference is the lane label itself, which
 * appears only in the log line a best-effort failure writes — and there is a
 * test for that too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeAgent } from "@/lib/agents/agent";
import { buildRoutingMap } from "@/lib/wiki/page/routing-map";
import type { EvidenceProposedPage } from "./merge-run";
import type { PlanningSlice } from "./planning-slices";
import type { ScoutResult } from "./scout-run";
import {
  foldScoutResults,
  type FoldScoutsInput,
  type ScoutLane,
  type ScoutPipelineDeps,
} from "./scout-pipeline";

const LANES: ScoutLane[] = ["foreground", "speculative"];

const slice = (): PlanningSlice => ({
  id: "area:auth",
  kind: "area",
  seedGaps: ["src/auth.ts"],
  contextFiles: ["src/session.ts"],
  edges: [],
  areaIds: ["AREA"],
  areaTitles: ["Auth"],
  nearbyPages: [],
  priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
});

const scout = (): ScoutResult => ({
  sliceId: slice().id,
  kind: "area",
  areaIds: ["AREA"],
  areaTitles: ["Auth"],
  nearbyPages: [],
  evidenceHash: "scout-auth",
  candidates: [
    {
      candidateId: "candidate:auth",
      title: "Token exchange",
      type: "flow",
      purpose: "Document the exchange.",
      topic: "Document the exchange.",
      candidate_references: [{ kind: "file", path: "src/auth.ts" }],
      seed_gaps_addressed: ["src/auth.ts"],
    },
  ],
  handoffs: [],
});

const proposal = (): EvidenceProposedPage => ({
  title: "Token exchange",
  type: "flow",
  purpose: "Document the exchange.",
  topic: "Document the exchange.",
  candidate_references: [{ kind: "file", path: "src/auth.ts" }],
  evidence: {
    sourceSliceIds: [slice().id],
    targetFiles: ["src/auth.ts"],
    nearbyPageIds: [],
    areaIds: ["AREA"],
    handoffs: [],
    evidenceHash: "proposal-auth",
    noveltyMatches: [],
  },
});

const map = () =>
  buildRoutingMap([
    {
      id: "AREA",
      slug: "auth",
      title: "Auth",
      type: "overview",
      role: "area",
      purpose: "Owns auth.",
      parent: null,
      provenance: "structural",
      referencePaths: ["src/auth.ts"],
    },
  ]);

let calls: {
  merge: Parameters<ScoutPipelineDeps["merge"]>[0][];
  fold: Parameters<ScoutPipelineDeps["foldHandoffs"]>[0][];
  persist: Parameters<ScoutPipelineDeps["persist"]>[0][];
};
let deps: ScoutPipelineDeps;

beforeEach(() => {
  calls = { merge: [], fold: [], persist: [] };
  deps = {
    merge: async (input) => {
      calls.merge.push(input);
      return { ok: true, pages: [proposal()], hiddenByDecisions: 0 };
    },
    foldHandoffs: async (input) => {
      calls.fold.push(input);
    },
    persist: async (input) => {
      calls.persist.push(input);
      return [{ id: "backlog-1", origin: "agent", ...proposal() }];
    },
  };
});

afterEach(() => vi.restoreAllMocks());

const fold = (lane: ScoutLane, overrides: Partial<FoldScoutsInput> = {}) =>
  foldScoutResults(
    {
      lane,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      agent: createFakeAgent({ respond: "" }),
      slices: [slice()],
      scouts: [scout()],
      map: map(),
      planningBrief: "brief",
      activeDecisions: [],
      pageBudget: 8,
      forcedParent: null,
      ...overrides,
    },
    deps,
  );

describe.each(LANES)("the %s lane", (lane) => {
  it("validates scout evidence against the slices it was scouted from", async () => {
    await fold(lane);

    // Without `slices` the merge cannot bound a candidate's citations to its
    // own Planning slice — the check the speculative lane used to skip.
    expect(calls.merge[0].slices?.map((entry) => entry.id)).toEqual([slice().id]);
    expect(calls.merge[0].existingMap).toBeDefined();
  });

  it("folds its Handoffs into the cross-batch frontier", async () => {
    await fold(lane);

    expect(calls.fold).toHaveLength(1);
    expect(calls.fold[0].scouts).toHaveLength(1);
    expect(calls.fold[0].slices.map((entry) => entry.id)).toEqual([slice().id]);
  });

  it("carries the Area jurisdiction into the durable backlog", async () => {
    await fold(lane, { forcedParent: "AREA" });

    expect(calls.persist[0].forcedParent).toBe("AREA");
  });

  it("folds Handoffs before writing the backlog", async () => {
    const order: string[] = [];
    deps.foldHandoffs = async () => {
      order.push("fold");
    };
    deps.persist = async () => {
      order.push("persist");
      return [];
    };

    await fold(lane);

    expect(order).toEqual(["fold", "persist"]);
  });

  it("keeps the proposals when the frontier fold fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    deps.foldHandoffs = async () => {
      throw new Error("frontier unavailable");
    };

    const result = await fold(lane);

    expect(result).toMatchObject({ ok: true });
    expect(calls.persist).toHaveLength(1);
  });

  it("degrades to in-memory drafts when the backlog write fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    deps.persist = async () => {
      throw new Error("disk full");
    };

    const result = await fold(lane);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.drafts.map((draft) => draft.title)).toEqual(["Token exchange"]);
  });

  it("reports the merge failure and writes nothing", async () => {
    deps.merge = async () => ({ ok: false, error: "agent returned nothing" });

    const result = await fold(lane);

    expect(result).toEqual({ ok: false, error: "agent returned nothing" });
    expect(calls.fold).toHaveLength(0);
    expect(calls.persist).toHaveLength(0);
  });

  it("counts the candidates that did not survive into a proposal", async () => {
    deps.merge = async () => ({ ok: true, pages: [], hiddenByDecisions: 1 });

    const result = await fold(lane);

    expect(result).toMatchObject({ ok: true, discarded: 1, hiddenByDecisions: 1 });
    // Nothing survived, so there is nothing to write — but the Handoffs the
    // scout paid for are still folded.
    expect(calls.persist).toHaveLength(0);
    expect(calls.fold).toHaveLength(1);
  });
});

describe("the declared difference between the lanes", () => {
  it("is the lane label, and it reaches only the best-effort log", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    deps.foldHandoffs = async () => {
      throw new Error("frontier unavailable");
    };

    for (const lane of LANES) await fold(lane);

    expect(logged.mock.calls.map(([message]) => message)).toEqual([
      "[scout-pipeline] foreground: failed to update the Handoff frontier:",
      "[scout-pipeline] speculative: failed to update the Handoff frontier:",
    ]);
    // Same arguments to the shared steps in both lanes.
    const [foreground, speculative] = calls.merge;
    expect(foreground.slices).toEqual(speculative.slices);
    expect(foreground.pageBudget).toEqual(speculative.pageBudget);
    expect(calls.persist[0].forcedParent).toEqual(calls.persist[1].forcedParent);
  });
});
