import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent } from "@/lib/agents";
import type { CoverageGap, CoverageGraph, CoverageReport } from "./coverage";
import { buildRoutingMap } from "./routing-map";
import type { RunPipelineOptions } from "./outline-run";
import { getState, patchState } from "./outline-state";
import { buildPlanningSlices } from "./planning-slices";
import { persistMergedProposals } from "./proposal-backlog";
import {
  reproposePlanning,
  startPlanning,
  type PlanningDeps,
} from "./planning-ops";

const existing = {
  slug: "existing",
  title: "Existing Page",
  type: "flow" as const,
  role: "content" as const,
  generatedAt: null,
  id: "PAGE",
  parent: null,
};

const area = { id: "AREA", slug: "area", title: "Area", url: "/area" };
const gap = (path = "src/a.ts"): CoverageGap => ({
  path,
  tier: "mapped",
  degree: 5,
  area,
});

function graph(gaps: CoverageGap[]): CoverageGraph {
  const report: CoverageReport = {
    totals: {
      files: gaps.length + 1,
      documented: 1,
      mapped: gaps.length,
      unmapped: 0,
    },
    areas: [],
    files: [],
    gaps,
  };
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
      referencePaths: gaps.map((item) => item.path),
    },
  ]);
  return { report, edges: [], map };
}

describe("lifecycle-aware Planning Module", () => {
  let cwd: string;
  let calls: RunPipelineOptions[];
  let deps: PlanningDeps;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-planning-"));
    calls = [];
    deps = {
      resolveAgent: () => ({ ok: true, agent: createFakeAgent({ respond: [] }) }),
      runPipeline: async (input) => {
        calls.push(input);
      },
      buildCoverageGraph: async () => graph([gap()]),
      listPages: async () => [],
      loadAreaOverview: async () => ({ id: "AREA", title: "Area", files: ["src/a.ts"] }),
      loadDecisions: async () => [],
    };
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("resolves a fresh default or Coverage intent to authoritative bootstrap", async () => {
    const result = await startPlanning(
      { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake", intent: { kind: "default" } },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(getState(cwd).scope).toEqual({ kind: "bootstrap" });
    expect(calls[0]?.preparedRun).toEqual({ kind: "bootstrap" });
  });

  it("returns a successful no-gaps summary without invoking an Agent pipeline", async () => {
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => graph([]);
    const result = await startPlanning(
      { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(getState(cwd).phase).toBe("summary");
    expect(getState(cwd).outcome?.kind).toBe("no-gaps");
    expect(calls).toHaveLength(0);
  });

  it("resolves an established default to a Coverage batch with one frozen scope", async () => {
    deps.listPages = async () => [existing];
    await startPlanning({ cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" }, deps);
    expect(getState(cwd).scope?.kind).toBe("batch");
    expect(getState(cwd).preparedRun?.kind).toBe("batch");
    expect(calls[0]?.preparedRun?.kind).toBe("batch");
  });

  it("reserves the next eligible slices for scout-ahead outside the current budget", async () => {
    const areaB = { id: "AREA-B", slug: "area-b", title: "Area B", url: "/area-b" };
    const gaps = [gap("src/a.ts"), { ...gap("src/b.ts"), area: areaB }];
    const currentGraph: CoverageGraph = {
      report: {
        totals: { files: 2, documented: 0, mapped: 2, unmapped: 0 },
        areas: [
          { overview: area, documented: 0, mapped: 1, total: 1 },
          { overview: areaB, documented: 0, mapped: 1, total: 1 },
        ],
        files: [],
        gaps,
      },
      edges: [],
      map: buildRoutingMap([
        {
          id: "AREA",
          slug: "area",
          title: "Area",
          type: "overview",
          role: "area",
          purpose: "Owns Area A.",
          parent: null,
          provenance: "outline",
          referencePaths: ["src/a.ts"],
        },
        {
          id: "AREA-B",
          slug: "area-b",
          title: "Area B",
          type: "overview",
          role: "area",
          purpose: "Owns Area B.",
          parent: null,
          provenance: "outline",
          referencePaths: ["src/b.ts"],
        },
      ]),
    };
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => currentGraph;

    await startPlanning({
      cwd,
      wikiDir: join(cwd, ".codewiki"),
      agentId: "fake",
      scoutBudget: 1,
    }, deps);

    const prepared = getState(cwd).preparedRun;
    expect(prepared?.kind).toBe("batch");
    if (prepared?.kind === "batch") {
      expect(prepared.slices).toHaveLength(1);
      expect(prepared.aheadSlices).toHaveLength(1);
      expect(prepared.aheadSlices?.[0]?.id).not.toBe(prepared.slices[0]?.id);
    }
  });

  it("recovers a fresh proposal backlog after process-state reset without rerunning Agents", async () => {
    const wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
    const currentGraph = graph([gap()]);
    const [planningSlice] = buildPlanningSlices({
      gaps: currentGraph.report.gaps,
      edges: currentGraph.edges,
      areas: currentGraph.report.areas,
      map: currentGraph.map,
    });
    await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [{
        title: "Recovered flow",
        type: "flow",
        purpose: "Recovered durable proposal.",
        topic: "Document the recovered flow.",
        candidate_references: [{ kind: "file", path: "src/a.ts" }],
        evidence: {
          sourceSliceIds: [planningSlice.id],
          targetFiles: ["src/a.ts"],
          nearbyPageIds: planningSlice.nearbyPages.map((page) => page.id),
          areaIds: planningSlice.areaIds,
          handoffs: [],
          evidenceHash: "recovered-evidence",
          noveltyMatches: [],
        },
      }],
      scouts: [{
        sliceId: planningSlice.id,
        kind: planningSlice.kind,
        areaIds: planningSlice.areaIds,
        areaTitles: planningSlice.areaTitles,
        nearbyPages: planningSlice.nearbyPages,
        evidenceHash: "scout-recovered",
        candidates: [],
        handoffs: [],
      }],
      slices: [planningSlice],
    });
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => currentGraph;

    const result = await startPlanning({ cwd, wikiDir, agentId: "fake" }, deps);

    expect(result.ok).toBe(true);
    expect(getState(cwd).phase).toBe("review");
    expect(getState(cwd).draftPages.map((page) => page.title)).toEqual(["Recovered flow"]);
    expect(calls).toHaveLength(0);
  });

  it("uses the selected Area slice and preserves the Area Page id", async () => {
    deps.listPages = async () => [existing];
    await startPlanning(
      {
        cwd,
        wikiDir: join(cwd, ".codewiki"),
        agentId: "fake",
        intent: { kind: "area", slug: "area" },
      },
      deps,
    );
    const scope = getState(cwd).scope;
    expect(scope?.kind).toBe("area");
    if (scope?.kind === "area") {
      expect(scope.parentId).toBe("AREA");
      expect(scope.coverage.targetFiles).toEqual(["src/a.ts"]);
    }
    expect(getState(cwd).preparedRun?.kind).toBe("area");
  });

  it("keeps Discovery secondary and supplies the bounded existing-wiki brief", async () => {
    deps.listPages = async () => [existing];
    await startPlanning(
      {
        cwd,
        wikiDir: join(cwd, ".codewiki"),
        agentId: "fake",
        intent: { kind: "discovery" },
      },
      deps,
    );
    expect(getState(cwd).scope).toEqual({ kind: "discovery", existingPageCount: 1 });
    expect(getState(cwd).preparedRun?.kind).toBe("discovery");
  });

  it("re-proposes a frozen batch without requiring Survey markdown", async () => {
    deps.listPages = async () => [existing];
    await startPlanning({ cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" }, deps);
    patchState(cwd, { phase: "review" });
    const result = await reproposePlanning(
      { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(calls.at(-1)?.reuseSurvey).toBe(true);
    expect(calls.at(-1)?.preparedRun?.kind).toBe("batch");
  });
});
