import { describe, expect, it, vi } from "vitest";
import { makePlanningDecision } from "./planning-decisions";
import type { CoverageGap, CoverageGraph } from "./coverage";
import { buildRoutingMap } from "./routing-map";
import type { ProposalBacklogEntry } from "./proposal-backlog";
import {
  buildPlanningResidueReport,
  classifyPlanningResidue,
  inspectPlanningResidue,
} from "./planning-residue";

const area = { id: "AREA", slug: "area", title: "Area", url: "/area" };

function graph(gaps: CoverageGap[]): CoverageGraph {
  const map = buildRoutingMap([
    {
      id: "AREA",
      slug: "area",
      title: "Area",
      type: "overview",
      role: "area",
      purpose: "Owns the Area.",
      parent: null,
      provenance: "outline",
      referencePaths: gaps.map((gap) => gap.path),
    },
  ]);
  return {
    report: {
      totals: { files: gaps.length, documented: 0, mapped: gaps.length, unmapped: 0 },
      areas: [],
      files: [],
      gaps,
    },
    edges: [],
    map,
  };
}

function gap(path: string): CoverageGap {
  return { path, tier: "mapped", degree: 1, area };
}

function backlogEntry(): ProposalBacklogEntry {
  return {
    id: "proposal-1",
    origin: "agent",
    title: "A handling",
    type: "module",
    purpose: "A current proposal.",
    topic: "Document A.",
    candidate_references: [],
    evidence: {
      sourceSliceIds: ["area:AREA"],
      targetFiles: ["src/a.ts"],
      nearbyPageIds: [],
      areaIds: ["AREA"],
      handoffs: [],
      evidenceHash: "proposal-evidence",
      noveltyMatches: [],
    },
    status: "ready",
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    sourceFiles: ["src/a.ts"],
    sourceHashes: { "src/a.ts": "source" },
    sliceEvidenceHashes: { "area:AREA": "current" },
    localEvidenceHashes: { "area:AREA": "local" },
    forcedParent: null,
  };
}

describe("planning residue classification", () => {
  it("classifies every live gap exactly once and reconciles totals", () => {
    const items = classifyPlanningResidue({
      gapPaths: ["await.ts", "decision.ts", "exhausted.ts", "none.ts"],
      sliceIdsByGap: new Map([
        ["decision.ts", ["slice:decision"]],
        ["exhausted.ts", ["slice:exhausted"]],
        ["await.ts", ["slice:await"]],
      ]),
      exhaustedSliceIds: new Set(["slice:decision", "slice:exhausted"]),
      currentProposalPaths: new Set(["await.ts"]),
      hiddenByDecisionPaths: new Set(["decision.ts"]),
    });

    expect(items).toEqual([
      { path: "await.ts", reason: "awaiting-planning" },
      { path: "decision.ts", reason: "hidden-by-decision" },
      { path: "exhausted.ts", reason: "exhausted" },
      { path: "none.ts", reason: "awaiting-planning" },
    ]);
    const report = buildPlanningResidueReport({
      graph: graph([
        gap("await.ts"),
        gap("decision.ts"),
        gap("exhausted.ts"),
        gap("none.ts"),
      ]),
      items,
    });
    expect(report.items).toHaveLength(report.coverage.nonDocumented);
    expect(Object.values(report.counts).reduce((sum, count) => sum + count, 0)).toBe(
      report.coverage.mapped + report.coverage.unmapped,
    );
  });

  it("gives decision-hidden precedence over exhaustion and keeps ready proposals awaiting", () => {
    const sliceIdsByGap = new Map([
      ["same.ts", ["slice:same"]],
      ["ready.ts", ["slice:ready"]],
    ]);
    const exhaustedSliceIds = new Set(["slice:same", "slice:ready"]);
    expect(
      classifyPlanningResidue({
        gapPaths: ["same.ts"],
        sliceIdsByGap,
        exhaustedSliceIds,
        currentProposalPaths: new Set(["same.ts"]),
        hiddenByDecisionPaths: new Set(["same.ts"]),
      }),
    ).toEqual([{ path: "same.ts", reason: "hidden-by-decision" }]);
    expect(
      classifyPlanningResidue({
        gapPaths: ["ready.ts"],
        sliceIdsByGap,
        exhaustedSliceIds,
        currentProposalPaths: new Set(["ready.ts"]),
      }),
    ).toEqual([{ path: "ready.ts", reason: "awaiting-planning" }]);
  });

  it("excludes vanished proposal targets because only live Coverage gaps enter the report", async () => {
    const currentGraph = graph([gap("src/a.ts")]);
    const entry = backlogEntry();
    const readBacklog = vi.fn(async () => [
      { ...entry, evidence: { ...entry.evidence!, targetFiles: ["src/vanished.ts"] } },
    ]);
    const report = await inspectPlanningResidue(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      {
        buildCoverageGraph: async () => currentGraph,
        readBacklog,
        readExhaustion: async () => ({ version: 1, entries: [], updatedAt: "" }),
        loadDecisions: async () => [],
        hashSlice: async () => "current",
      },
    );
    expect(report.items).toEqual([{ path: "src/a.ts", reason: "awaiting-planning" }]);
    expect(readBacklog).toHaveBeenCalledWith("/repo/.codewiki");
  });

  it("uses active decisions for hidden-by-decision before an exhausted slice", async () => {
    const currentGraph = graph([gap("src/a.ts")]);
    const entry = backlogEntry();
    const decision = makePlanningDecision({ proposal: entry, reason: "not-useful" });
    const report = await inspectPlanningResidue(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      {
        buildCoverageGraph: async () => currentGraph,
        readBacklog: async () => [entry],
        readExhaustion: async () => ({
          version: 1,
          entries: [{ sliceId: "area:AREA", evidenceHash: "current", exhaustedAt: "now" }],
          updatedAt: "now",
        }),
        loadDecisions: async () => [decision],
        hashSlice: async () => "current",
        hashSourceFiles: async (_cwd, files) =>
          Object.fromEntries(files.map((path) => [path, "source"])),
      },
    );
    expect(report.items).toEqual([{ path: "src/a.ts", reason: "hidden-by-decision" }]);
  });

  it("keeps a current frontier proposal hidden by its active decision", async () => {
    const currentGraph = graph([gap("src/a.ts")]);
    const entry = {
      ...backlogEntry(),
      evidence: {
        ...backlogEntry().evidence!,
        sourceSliceIds: ["frontier:flow"],
      },
      sliceEvidenceHashes: {},
    };
    const decision = makePlanningDecision({ proposal: entry, reason: "not-useful" });
    const report = await inspectPlanningResidue(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      {
        buildCoverageGraph: async () => currentGraph,
        readBacklog: async () => [entry],
        readExhaustion: async () => ({ version: 1, entries: [], updatedAt: "now" }),
        loadDecisions: async () => [decision],
        hashSlice: async () => "current",
        hashSourceFiles: async (_cwd, files) =>
          Object.fromEntries(files.map((path) => [path, "source"])),
      },
    );
    expect(report.items).toEqual([{ path: "src/a.ts", reason: "hidden-by-decision" }]);
  });

  it("revives a frontier proposal when one source file changes", async () => {
    const currentGraph = graph([gap("src/a.ts")]);
    const entry = {
      ...backlogEntry(),
      evidence: {
        ...backlogEntry().evidence!,
        sourceSliceIds: ["frontier:flow"],
      },
      sliceEvidenceHashes: {},
    };
    const decision = makePlanningDecision({ proposal: entry, reason: "not-useful" });
    const report = await inspectPlanningResidue(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      {
        buildCoverageGraph: async () => currentGraph,
        readBacklog: async () => [entry],
        readExhaustion: async () => ({ version: 1, entries: [], updatedAt: "now" }),
        loadDecisions: async () => [decision],
        hashSlice: async () => "current",
        hashSourceFiles: async (_cwd, files) =>
          Object.fromEntries(files.map((path) => [path, "changed"])),
      },
    );
    expect(report.items).toEqual([{ path: "src/a.ts", reason: "awaiting-planning" }]);
  });

  it("fails open when the source hash operation is unavailable", async () => {
    const currentGraph = graph([gap("src/a.ts")]);
    const entry = backlogEntry();
    const decision = makePlanningDecision({ proposal: entry, reason: "not-useful" });
    const report = await inspectPlanningResidue(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      {
        buildCoverageGraph: async () => currentGraph,
        readBacklog: async () => [entry],
        readExhaustion: async () => ({
          version: 1,
          entries: [{ sliceId: "area:AREA", evidenceHash: "current", exhaustedAt: "now" }],
          updatedAt: "now",
        }),
        loadDecisions: async () => [decision],
        hashSlice: async () => "current",
        hashSourceFiles: async () => {
          throw new Error("read failed");
        },
      },
    );
    expect(report.items).toEqual([{ path: "src/a.ts", reason: "awaiting-planning" }]);
  });
});
