/**
 * Resolution as its own half (COD-175).
 *
 * The property worth pinning is the equivalence: whatever a dry
 * `resolvePlanningIntent` describes is exactly what `startPlanning` goes on to
 * write and run, and resolving on its own writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoverageGap, CoverageGraph, CoverageReport } from "@/lib/wiki/coverage/coverage";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import type { RunPipelineOptions } from "./outline-run";
import {
  getState,
  resetState,
  type PlanningScope,
  type PreparedPlanningRun,
} from "./outline-state";
import { buildPlanningSlices } from "./planning-slices";
import { persistMergedProposals } from "./proposal-backlog";
import { resolvePlanningIntent, startPlanning, type PlanningDeps } from "./planning-ops";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";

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
const gap = (path = "src/a.ts"): CoverageGap => ({ path, tier: "mapped", degree: 5, betweenness: 0, bridge: false, area });

function graph(gaps: CoverageGap[]): CoverageGraph {
  const report: CoverageReport = {
    totals: { files: gaps.length + 1, documented: 1, mapped: gaps.length, unmapped: 0 },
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

let cwd: string;
let wikiDir: string;
let calls: RunPipelineOptions[];
let deps: PlanningDeps;

beforeEach(async () => {
  cwd = await scratchDir("codewiki-intent-");
  wikiDir = join(cwd, ".codewiki");
  calls = [];
  deps = {
    resolveAgent: async () => ({ ok: true, agent: createFakeAgent({ respond: [] }) }),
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

/** Seed a durable, still-valid proposal so the next resolution is warm. */
async function seedReadyProposal(currentGraph: CoverageGraph) {
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
  const [slice] = buildPlanningSlices({
    gaps: currentGraph.report.gaps,
    edges: currentGraph.edges,
    areas: currentGraph.report.areas,
    map: currentGraph.map,
  });
  await persistMergedProposals({
    cwd,
    wikiDir,
    proposals: [
      {
        title: "Recovered flow",
        type: "flow",
        purpose: "Recovered durable proposal.",
        topic: "Document the recovered flow.",
        candidate_references: [{ kind: "file", path: "src/a.ts" }],
        evidence: {
          sourceSliceIds: [slice.id],
          targetFiles: ["src/a.ts"],
          nearbyPageIds: slice.nearbyPages.map((page) => page.id),
          areaIds: slice.areaIds,
          handoffs: [],
          evidenceHash: "recovered-evidence",
          noveltyMatches: [],
        },
      },
    ],
    scouts: [
      {
        sliceId: slice.id,
        kind: slice.kind,
        areaIds: slice.areaIds,
        areaTitles: slice.areaTitles,
        nearbyPages: slice.nearbyPages,
        evidenceHash: "scout-recovered",
        candidates: [],
        handoffs: [],
      },
    ],
    slices: [slice],
  });
}

describe("what a resolution decides", () => {
  it("names the start for each shape of intent", async () => {
    const fresh = await resolvePlanningIntent({ cwd, wikiDir }, deps);
    expect(fresh).toMatchObject({ ok: true, start: "pipeline" });
    expect(fresh.ok && fresh.preparedRun.kind).toBe("bootstrap");

    deps.listPages = async () => [existing];
    const batch = await resolvePlanningIntent({ cwd, wikiDir }, deps);
    expect(batch).toMatchObject({ ok: true, start: "pipeline" });
    expect(batch.ok && batch.scope.kind).toBe("batch");

    deps.buildCoverageGraph = async () => graph([]);
    const covered = await resolvePlanningIntent({ cwd, wikiDir }, deps);
    expect(covered).toMatchObject({ ok: true, start: "no-gaps" });
    expect(covered.ok && covered.outcome?.kind).toBe("no-gaps");
  });

  it("carries the reusable proposals a warm queue would open", async () => {
    const currentGraph = graph([gap()]);
    await seedReadyProposal(currentGraph);
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => currentGraph;

    const resolution = await resolvePlanningIntent({ cwd, wikiDir }, deps);

    expect(resolution).toMatchObject({ ok: true, start: "warm-queue" });
    expect(resolution.ok && resolution.reusableDrafts.map((draft) => draft.title)).toEqual([
      "Recovered flow",
    ]);
    // The frontier was aged under the id minted for this batch; a pipeline
    // later run over the prepared scope (a replan) completes under the same
    // one, so the batch is one observation (COD-168).
    expect(resolution.ok && resolution.preparedRun).toMatchObject({
      frontierRunId: expect.any(String),
    });
  });

  it("returns the refusal a start would return, before reading anything", async () => {
    let read = false;
    deps.listPages = async () => {
      read = true;
      return [];
    };

    const resolution = await resolvePlanningIntent({ cwd, wikiDir, pageBudget: 0 }, deps);

    expect(resolution.ok).toBe(false);
    expect(!resolution.ok && resolution.result).toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    expect(read).toBe(false);
  });

  it("refuses an Area intent against a wiki that does not exist yet", async () => {
    const resolution = await resolvePlanningIntent(
      { cwd, wikiDir, intent: { kind: "area", slug: "area" } },
      deps,
    );

    expect(resolution.ok).toBe(false);
    expect(!resolution.ok && resolution.result).toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
  });
});

describe("resolving versus starting", () => {
  it("describes exactly the run a start then writes", async () => {
    deps.listPages = async () => [existing];

    const resolution = await resolvePlanningIntent(
      { cwd, wikiDir, intent: { kind: "area", slug: "area" } },
      deps,
    );
    await startPlanning(
      { cwd, wikiDir, agentId: "fake", intent: { kind: "area", slug: "area" } },
      deps,
    );

    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    const state = getState(cwd);
    // Two resolutions stamp their own capture clock and mint their own batch
    // run id; every decision either one made must otherwise be identical.
    const scopeOf = (scope: PlanningScope | undefined) =>
      scope && scope.kind === "area"
        ? { ...scope, coverage: { ...scope.coverage, capturedAt: "" } }
        : scope;
    const runOf = (run: PreparedPlanningRun | undefined) =>
      run && (run.kind === "area" || run.kind === "batch")
        ? { ...run, frontierRunId: "" }
        : run;
    expect(scopeOf(state.scope)).toEqual(scopeOf(resolution.scope));
    expect(runOf(state.preparedRun)).toEqual(runOf(resolution.preparedRun));
    expect(runOf(calls[0]?.preparedRun)).toEqual(runOf(resolution.preparedRun));
  });

  it("writes no run state of its own", async () => {
    deps.listPages = async () => [existing];
    resetState(cwd);

    await resolvePlanningIntent({ cwd, wikiDir }, deps);

    const state = getState(cwd);
    expect(state.phase).toBe("idle");
    expect(state.scope).toBeUndefined();
    expect(state.preparedRun).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("leaves a run already in flight untouched, and refuses to start beside it", async () => {
    deps.listPages = async () => [existing];
    await startPlanning({ cwd, wikiDir, agentId: "fake" }, deps);
    const inFlight = getState(cwd).preparedRun;

    // Resolution is read-only, so it answers even mid-run; only starting conflicts.
    const resolution = await resolvePlanningIntent({ cwd, wikiDir }, deps);
    const second = await startPlanning({ cwd, wikiDir, agentId: "fake" }, deps);

    expect(resolution.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(getState(cwd).preparedRun).toEqual(inFlight);
    expect(calls).toHaveLength(1);
  });
});
