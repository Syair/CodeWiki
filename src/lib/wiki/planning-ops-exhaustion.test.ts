import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import { contentHash } from "@/lib/drift/hash";
import type { CoverageGap, CoverageGraph } from "./coverage";
import {
  _frontierInternals,
  writeHandoffFrontier,
  type FrontierEntry,
} from "./handoff-frontier";
import { buildRoutingMap } from "./routing-map";
import { getState } from "./outline-state";
import { buildPlanningSlices } from "./planning-slices";
import { scoutEvidenceHashForSlice } from "./scout-run";
import { recordExhaustedSlices } from "./slice-exhaustion";
import { startPlanning, type PlanningDeps } from "./planning-ops";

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
const otherArea = { id: "OTHER", slug: "other", title: "Other", url: "/other" };
const gap = (path = "src/a.ts", owner = area): CoverageGap => ({
  path,
  tier: "mapped",
  degree: 1,
  area: owner,
});

function graph(): CoverageGraph {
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
      referencePaths: ["src/a.ts"],
    },
  ]);
  return {
    report: {
      totals: { files: 1, documented: 0, mapped: 1, unmapped: 0 },
      areas: [],
      files: [],
      gaps: [gap()],
    },
    edges: [],
    map,
  };
}

function flowGraph(): CoverageGraph {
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
      referencePaths: ["src/a.ts"],
    },
    {
      id: "OTHER",
      slug: "other",
      title: "Other",
      type: "overview",
      role: "area",
      purpose: "Owns the other Area.",
      parent: null,
      provenance: "outline",
      referencePaths: ["src/b.ts"],
    },
  ]);
  return {
    report: {
      totals: { files: 2, documented: 0, mapped: 2, unmapped: 0 },
      areas: [],
      files: [],
      gaps: [gap(), gap("src/b.ts", otherArea)],
    },
    edges: [],
    map,
  };
}

function rotationGraph(): CoverageGraph {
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
      referencePaths: ["src/a.ts"],
    },
    {
      id: "OTHER",
      slug: "other",
      title: "Other",
      type: "overview",
      role: "area",
      purpose: "Owns the other Area.",
      parent: null,
      provenance: "outline",
      referencePaths: ["src/b.ts"],
    },
  ]);
  return {
    report: {
      totals: { files: 2, documented: 1, mapped: 2, unmapped: 0 },
      areas: [
        { overview: area, documented: 0, mapped: 1, total: 1 },
        { overview: otherArea, documented: 1, mapped: 1, total: 2 },
      ],
      files: [],
      gaps: [gap(), gap("src/b.ts", otherArea)],
    },
    edges: [],
    map,
  };
}
function syntheticFlowEntries(): FrontierEntry[] {
  const citedPaths = ["src/a.ts", "src/b.ts"];
  const fingerprint = _frontierInternals.frontierFingerprint(
    citedPaths,
    (path) =>
      contentHash(path === "src/a.ts" ? "export const a = 1;" : "export const b = 2;"),
  );
  const makeEntry = (
    sourceSliceId: string,
    direction: "emit" | "consume",
    areaId: string,
  ): FrontierEntry => ({
    id: _frontierInternals.frontierEntryId({
      kind: "import",
      key: "src/a.ts -> src/b.ts",
      direction,
      sourceSliceId,
    }),
    kind: "import",
    key: "src/a.ts -> src/b.ts",
    direction,
    sourceSliceId,
    sourceAreaIds: [areaId],
    citedPaths,
    evidenceFingerprint: fingerprint,
    counterpartCandidates: [],
    state: "matched",
    lastObservedRun: "run-0",
    observedRuns: 0,
    matchGroup: "frontier:synthetic",
  });
  return [
    makeEntry("area:AREA", "emit", "AREA"),
    makeEntry("area:OTHER", "consume", "OTHER"),
  ];
}

describe("Planning selection and exhausted slices", () => {
  let cwd: string;
  let wikiDir: string;
  let calls: number;
  let selectedSliceIds: string[];
  let deps: PlanningDeps;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-planning-exhaustion-"));
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
    await writeFile(join(cwd, "src/b.ts"), "export const b = 2;", "utf8");
    calls = 0;
    selectedSliceIds = [];
    deps = {
      resolveAgent: async () => ({ ok: true, agent: createFakeAgent({ respond: [] }) }),
      runPipeline: async ({ preparedRun }) => {
        calls++;
        selectedSliceIds = "slices" in preparedRun
          ? preparedRun.slices.map((slice) => slice.id)
          : [];
      },
      buildCoverageGraph: async () => graph(),
      listPages: async () => [existing],
      loadAreaOverview: async () => ({ id: "AREA", title: "Area", files: ["src/a.ts"] }),
      loadDecisions: async () => [],
    };
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("filters an unchanged exhausted slice before the pipeline can scout it", async () => {
    const [planningSlice] = buildPlanningSlices({
      gaps: graph().report.gaps,
      edges: [],
      areas: [],
      map: graph().map,
    });
    const evidenceHash = await scoutEvidenceHashForSlice(planningSlice, cwd);
    await recordExhaustedSlices({
      wikiDir,
      scouts: [{ sliceId: planningSlice.id, evidenceHash }],
      survivingSliceIds: [],
    });

    const result = await startPlanning({ cwd, wikiDir, agentId: "fake" }, deps);

    expect(result.ok).toBe(true);
    expect(calls).toBe(0);
    expect(getState(cwd).phase).toBe("summary");
    const prepared = getState(cwd).preparedRun;
    expect(prepared?.kind).toBe("batch");
    if (!prepared || prepared.kind !== "batch") throw new Error("expected batch preparation");
    expect(prepared.slices).toEqual([]);
  });

  it("keeps a synthesized frontier Flow slice when its source Areas are exhausted", async () => {
    deps.buildCoverageGraph = async () => flowGraph();
    const repositorySlices = buildPlanningSlices({
      gaps: flowGraph().report.gaps,
      edges: [],
      areas: flowGraph().report.areas,
      map: flowGraph().map,
    });
    await recordExhaustedSlices({
      wikiDir,
      scouts: await Promise.all(
        repositorySlices.map(async (slice) => ({
          sliceId: slice.id,
          evidenceHash: await scoutEvidenceHashForSlice(slice, cwd),
        })),
      ),
      survivingSliceIds: [],
    });
    const frontier = {
      version: 1 as const,
      entries: syntheticFlowEntries(),
      pendingFlowSliceIds: [],
      updatedAt: new Date().toISOString(),
    };
    await writeHandoffFrontier(wikiDir, frontier);

    const result = await startPlanning({ cwd, wikiDir, agentId: "fake" }, deps);

    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
    expect(selectedSliceIds).toContain("frontier:synthetic");
    expect(selectedSliceIds).toEqual(["frontier:synthetic"]);
  });
  it("does not rotate to a lower-progress Area when all of its slices are exhausted", async () => {
    deps.buildCoverageGraph = async () => rotationGraph();
    const [exhaustedSlice] = buildPlanningSlices({
      gaps: rotationGraph().report.gaps,
      edges: [],
      areas: rotationGraph().report.areas,
      map: rotationGraph().map,
    });
    await recordExhaustedSlices({
      wikiDir,
      scouts: [{
        sliceId: exhaustedSlice.id,
        evidenceHash: await scoutEvidenceHashForSlice(exhaustedSlice, cwd),
      }],
      survivingSliceIds: [],
    });

    const result = await startPlanning(
      { cwd, wikiDir, agentId: "fake", scoutBudget: 1 },
      deps,
    );

    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
    expect(selectedSliceIds).toEqual(["area:OTHER"]);
  });
  it("revives the slice after a scoped source file changes", async () => {
    const [planningSlice] = buildPlanningSlices({
      gaps: graph().report.gaps,
      edges: [],
      areas: [],
      map: graph().map,
    });
    const evidenceHash = await scoutEvidenceHashForSlice(planningSlice, cwd);
    await recordExhaustedSlices({
      wikiDir,
      scouts: [{ sliceId: planningSlice.id, evidenceHash }],
      survivingSliceIds: [],
    });
    await writeFile(join(cwd, "src/a.ts"), "export const a = 2;", "utf8");

    const result = await startPlanning({ cwd, wikiDir, agentId: "fake" }, deps);

    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
    const prepared = getState(cwd).preparedRun;
    expect(prepared?.kind).toBe("batch");
    if (!prepared || prepared.kind !== "batch") throw new Error("expected batch preparation");
    expect(prepared.slices).toHaveLength(1);
  });
});
