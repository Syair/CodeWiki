import { describe, expect, it } from "vitest";
import {
  proposalTargetHits,
  estimatePlanImpact,
  type EstimateProposal,
} from "./coverage-estimate";
import type { CandidateReference } from "@/lib/wiki/generation/generation-evidence";

/**
 * COD-72: the estimate is a planning aid over advisory candidate references
 * intersected with the run's snapshotted target files. These pin the
 * load-bearing behaviours: intersection, per-proposal + plan-level dedup,
 * selection changes, and graceful empty handling.
 */

const fileRef = (path: string): CandidateReference => ({ kind: "file", path });
const symRef = (path: string, symbol: string): CandidateReference => ({
  kind: "symbol",
  path,
  symbol,
});

const proposal = (id: string, refs: CandidateReference[]): EstimateProposal => ({
  id,
  candidate_references: refs,
});

const TARGETS = ["src/a.ts", "src/b.ts", "src/c.ts"];

describe("proposalTargetHits", () => {
  it("returns only the candidate refs that hit a target file, deduped", () => {
    const hits = proposalTargetHits(
      [fileRef("src/a.ts"), symRef("src/a.ts", "foo"), fileRef("src/x.ts")],
      TARGETS,
    );
    expect(hits).toEqual(["src/a.ts"]); // a.ts once despite two refs; x.ts not a target
  });

  it("is empty when the proposal has no candidate references", () => {
    expect(proposalTargetHits([], TARGETS)).toEqual([]);
  });

  it("is empty when there are no target files", () => {
    expect(proposalTargetHits([fileRef("src/a.ts")], [])).toEqual([]);
  });

  it("orders hits by the ranked target order, not the reference order", () => {
    const hits = proposalTargetHits([fileRef("src/c.ts"), fileRef("src/a.ts")], TARGETS);
    expect(hits).toEqual(["src/a.ts", "src/c.ts"]);
  });
});

describe("estimatePlanImpact", () => {
  it("unions kept proposals without double-counting a shared file", () => {
    const proposals = [
      proposal("p1", [fileRef("src/a.ts"), fileRef("src/b.ts")]),
      proposal("p2", [fileRef("src/b.ts"), fileRef("src/c.ts")]), // b.ts shared with p1
    ];
    const impact = estimatePlanImpact(proposals, new Set(["p1", "p2"]), TARGETS);

    expect(impact.addressed).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(impact.estimatedGain).toBe(3); // b.ts counted once
    expect(impact.unaddressed).toEqual([]);
    expect(impact.targetTotal).toBe(3);
    expect(impact.perProposal.p1).toEqual(["src/a.ts", "src/b.ts"]);
    expect(impact.perProposal.p2).toEqual(["src/b.ts", "src/c.ts"]);
  });

  it("excludes deselected proposals so the estimate tracks the selection", () => {
    const proposals = [
      proposal("p1", [fileRef("src/a.ts")]),
      proposal("p2", [fileRef("src/b.ts"), fileRef("src/c.ts")]),
    ];
    // Only p1 kept.
    const impact = estimatePlanImpact(proposals, new Set(["p1"]), TARGETS);

    expect(impact.addressed).toEqual(["src/a.ts"]);
    expect(impact.estimatedGain).toBe(1);
    expect(impact.unaddressed).toEqual(["src/b.ts", "src/c.ts"]);
    expect(impact.perProposal.p2).toBeUndefined(); // not kept → not scored
  });

  it("reports every target as unaddressed when nothing is kept", () => {
    const proposals = [proposal("p1", [fileRef("src/a.ts")])];
    const impact = estimatePlanImpact(proposals, new Set(), TARGETS);

    expect(impact.estimatedGain).toBe(0);
    expect(impact.addressed).toEqual([]);
    expect(impact.unaddressed).toEqual(TARGETS);
  });

  it("claims no impact when kept proposals have empty candidate references", () => {
    const proposals = [proposal("p1", []), proposal("p2", [])];
    const impact = estimatePlanImpact(proposals, new Set(["p1", "p2"]), TARGETS);

    expect(impact.estimatedGain).toBe(0);
    expect(impact.unaddressed).toEqual(TARGETS);
    expect(impact.perProposal.p1).toEqual([]);
  });

  it("ignores candidate refs to non-target files", () => {
    const proposals = [proposal("p1", [fileRef("src/unrelated.ts"), fileRef("src/a.ts")])];
    const impact = estimatePlanImpact(proposals, new Set(["p1"]), TARGETS);

    expect(impact.addressed).toEqual(["src/a.ts"]);
    expect(impact.estimatedGain).toBe(1);
  });

  // COD-94 (WI8): with a target→Area map, report Area breadth and count cross-Area
  // Flows (a kept proposal whose addressed targets span >1 Area).
  it("reports Area breadth and counts cross-Area Flows", () => {
    const areas = { "src/a.ts": "areaA", "src/b.ts": "areaB", "src/c.ts": "areaB" };
    const proposals = [
      proposal("cross", [fileRef("src/a.ts"), fileRef("src/b.ts")]), // spans A + B
      proposal("single", [fileRef("src/c.ts")]), // areaB only
    ];
    const impact = estimatePlanImpact(proposals, new Set(["cross", "single"]), TARGETS, areas);

    expect(impact.areasAddressed).toEqual(["areaA", "areaB"]);
    expect(impact.crossAreaFlows).toBe(1); // only "cross" spans two Areas
  });

  it("defaults breadth to empty when no target→Area map is supplied", () => {
    const impact = estimatePlanImpact(
      [proposal("p1", [fileRef("src/a.ts")])],
      new Set(["p1"]),
      TARGETS,
    );
    expect(impact.areasAddressed).toEqual([]);
    expect(impact.crossAreaFlows).toBe(0);
  });
});
