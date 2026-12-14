import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoverageGap, CoverageGraph, CoverageReport } from "@/lib/wiki/coverage/coverage";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import type { RunPipelineOptions } from "./outline-run";
import { getState, patchState, resetState, setError } from "./outline-state";
import { buildPlanningSlices } from "./planning-slices";
import { persistMergedProposals } from "./proposal-backlog";
import { scratchDir } from "@/test/scratch-dir";
import {
  MAX_AREA_PLAN_TARGETS,
  reproposePlanning,
  inspectPlanningQueue,
  startPlanning,
  type PlanningDeps,
} from "./planning-ops";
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
const gap = (path = "src/a.ts"): CoverageGap => ({
  path,
  tier: "mapped",
  degree: 5,
  betweenness: 0,
  bridge: false,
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
    cwd = await scratchDir("codewiki-planning-");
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

  it("resolves a fresh default or Coverage intent to authoritative bootstrap", async () => {
    const result = await startPlanning(
      { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake", intent: { kind: "default" } },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(getState(cwd).scope).toEqual({ kind: "bootstrap" });
    expect(calls[0]?.preparedRun).toEqual({ kind: "bootstrap" });
  });

  describe("two tabs starting at once", () => {
    it("refuses the second start while the first is still preparing", async () => {
      // Hold resolution open so both starts sit inside the window the phase
      // check alone leaves open.
      let releaseResolution: () => void = () => {};
      const firstIsResolving = new Promise<void>((resolve) => {
        deps.listPages = async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseResolution = release;
          });
          return [];
        };
      });

      const first = startPlanning(
        { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" },
        deps,
      );
      await firstIsResolving;
      const second = await startPlanning(
        { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" },
        deps,
      );

      expect(second).toMatchObject({ ok: false, error: { code: "conflict" } });
      releaseResolution();
      expect((await first).ok).toBe(true);
      // One preparation, so one Survey: the second start never reset the run.
      expect(calls).toHaveLength(1);
    });

    it("releases the claim when preparation fails, so a retry can start", async () => {
      deps.listPages = async () => {
        throw new Error("coverage unreadable");
      };
      const failed = await startPlanning(
        { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" },
        deps,
      );
      expect(failed).toMatchObject({ ok: false, error: { code: "internal" } });

      deps.listPages = async () => [];
      const retry = await startPlanning(
        { cwd, wikiDir: join(cwd, ".codewiki"), agentId: "fake" },
        deps,
      );
      expect(retry.ok).toBe(true);
    });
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

  it("opens 8, 16, or 24 diverse ready proposals without widening the scout run", async () => {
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
      proposals: Array.from({ length: 30 }, (_, index) => ({
        title: `Ready flow ${index}`,
        type: "flow" as const,
        purpose: `Ready purpose ${index}`,
        topic: `Document ready flow ${index}.`,
        candidate_references: [{ kind: "file" as const, path: "src/a.ts" }],
        evidence: {
          sourceSliceIds: [planningSlice.id],
          targetFiles: ["src/a.ts"],
          nearbyPageIds: [],
          areaIds: planningSlice.areaIds,
          handoffs: [],
          evidenceHash: `ready-${index}`,
          noveltyMatches: [],
        },
      })),
      scouts: [{
        sliceId: planningSlice.id,
        kind: planningSlice.kind,
        areaIds: planningSlice.areaIds,
        areaTitles: planningSlice.areaTitles,
        nearbyPages: planningSlice.nearbyPages,
        evidenceHash: "scout-ready",
        candidates: [],
        handoffs: [],
      }],
      slices: [planningSlice],
    });
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => currentGraph;

    // A budget past the largest review batch fills only that batch.
    for (const [pageBudget, drafts] of [[8, 8], [16, 16], [24, 24], [200, 24]]) {
      resetState(cwd);
      calls = [];
      const result = await startPlanning({ cwd, wikiDir, agentId: "fake", pageBudget }, deps);
      expect(result.ok).toBe(true);
      expect(getState(cwd).phase).toBe("review");
      expect(getState(cwd).draftPages).toHaveLength(drafts);
      expect(calls).toHaveLength(0);
    }
  });

  it("uses the reader's Page count without another corpus walk, including on an empty wiki", async () => {
    const wikiDir = join(cwd, ".codewiki");
    let builds = 0;
    const readers = {
      listPages: async () => { throw new Error("unexpected second read"); },
      buildCoverageGraph: async () => {
        builds++;
        return graph([]);
      },
      loadDecisions: async () => [],
    };
    const empty = await inspectPlanningQueue({ cwd, wikiDir, pageCount: 0 }, readers);
    expect(builds).toBe(0);
    const full = await inspectPlanningQueue({ cwd, wikiDir, pageCount: 1 }, readers);
    expect(builds).toBe(1);
    expect(full).toEqual(empty);
  });

  it("reports an Agent-free live queue summary", async () => {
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
      cwd, wikiDir,
      proposals: [{
        title: "Queued flow", type: "flow", purpose: "Queued.", topic: "Queued.",
        candidate_references: [{ kind: "file", path: "src/a.ts" }],
        evidence: {
          sourceSliceIds: [planningSlice.id], targetFiles: ["src/a.ts"], nearbyPageIds: [],
          areaIds: planningSlice.areaIds, handoffs: [], evidenceHash: "queued",
          noveltyMatches: [],
        },
      }],
      scouts: [{
        sliceId: planningSlice.id, kind: planningSlice.kind,
        areaIds: planningSlice.areaIds, areaTitles: planningSlice.areaTitles,
        nearbyPages: planningSlice.nearbyPages, evidenceHash: "queued-scout",
        candidates: [], handoffs: [],
      }],
      slices: [planningSlice],
    });

    const summary = await inspectPlanningQueue({ cwd, wikiDir }, {
      listPages: async () => [existing],
      buildCoverageGraph: async () => currentGraph,
      loadDecisions: async () => [],
    });

    expect(summary).toMatchObject({
      readyProposals: 1,
      areasRepresented: 1,
      targetGapsRepresented: 1,
      remainingLiveGaps: 1,
    });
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

  it("keeps every micro-slice when an Area exceeds the per-slice target cap", async () => {
    const gaps = Array.from({ length: 20 }, (_, index) =>
      gap(`src/feature-${String(index).padStart(2, "0")}.ts`),
    );
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => graph(gaps);
    deps.loadAreaOverview = async () => ({
      id: "AREA",
      title: "Area",
      files: gaps.map((item) => item.path),
    });

    const result = await startPlanning(
      {
        cwd,
        wikiDir: join(cwd, ".codewiki"),
        agentId: "fake",
        intent: { kind: "area", slug: "area" },
        scoutBudget: 8,
      },
      deps,
    );

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const prepared = calls[0].preparedRun;
    expect(prepared.kind).toBe("area");
    if (prepared.kind !== "area") return;
    expect(prepared.slices.length).toBeGreaterThan(1);
    expect(prepared.slices.every((slice) => slice.areaIds.includes("AREA"))).toBe(true);
    expect(new Set(prepared.slices.flatMap((slice) => slice.seedGaps))).toEqual(
      new Set(gaps.map((item) => item.path)),
    );
  });

  it("builds the Area file membership index once for all coverage gaps", async () => {
    const gaps = Array.from({ length: 120 }, (_, index) =>
      gap(`src/feature-${String(index).padStart(3, "0")}.ts`),
    );
    const matchingFiles = gaps
      .filter((_, index) => index % 3 !== 0)
      .map((item) => item.path);
    const expectedTargetFiles = matchingFiles.slice(0, MAX_AREA_PLAN_TARGETS);
    const files = [...matchingFiles].reverse();
    let fileIterations = 0;
    const trackedFiles = {
      [Symbol.iterator](): Iterator<string> {
        fileIterations += 1;
        return files[Symbol.iterator]();
      },
    } as unknown as string[];
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => graph(gaps);
    deps.loadAreaOverview = async () => ({ id: "AREA", title: "Area", files: trackedFiles });

    const result = await startPlanning(
      {
        cwd,
        wikiDir: join(cwd, ".codewiki"),
        agentId: "fake",
        intent: { kind: "area", slug: "area" },
      },
      deps,
    );

    expect(result.ok).toBe(true);
    expect(fileIterations).toBe(1);
    expect(calls).toHaveLength(1);
    const scope = getState(cwd).scope;
    expect(scope?.kind).toBe("area");
    if (scope?.kind !== "area") return;
    expect(scope.coverage.targetFiles).toEqual(expectedTargetFiles);
  });

  it("filters the shared ready backlog to an Area and retains its parent semantics", async () => {
    const wikiDir = join(cwd, ".codewiki");
    const areaB = { id: "AREA-B", slug: "area-b", title: "Area B", url: "/area-b" };
    const gaps = [gap("src/a.ts"), { ...gap("src/b.ts"), area: areaB }];
    const currentGraph: CoverageGraph = {
      report: {
        totals: { files: 2, documented: 0, mapped: 2, unmapped: 0 },
        areas: [
          { overview: area, documented: 0, mapped: 1, total: 1 },
          { overview: areaB, documented: 0, mapped: 1, total: 1 },
        ],
        files: [], gaps,
      },
      edges: [],
      map: buildRoutingMap([
        {
          id: "AREA", slug: "area", title: "Area", type: "overview", role: "area",
          purpose: "Owns Area A.", parent: null, provenance: "outline",
          referencePaths: ["src/a.ts"],
        },
        {
          id: "AREA-B", slug: "area-b", title: "Area B", type: "overview", role: "area",
          purpose: "Owns Area B.", parent: null, provenance: "outline",
          referencePaths: ["src/b.ts"],
        },
      ]),
    };
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
    await writeFile(join(cwd, "src/b.ts"), "export const b = 1;", "utf8");
    const slices = buildPlanningSlices({
      gaps, edges: [], areas: currentGraph.report.areas, map: currentGraph.map,
    });
    for (const planningSlice of slices) {
      const target = planningSlice.seedGaps[0];
      await persistMergedProposals({
        cwd, wikiDir,
        proposals: [{
          title: planningSlice.id === "area:AREA" ? "Authentication request path" : "Billing queue worker",
          type: "flow",
          purpose: "Area-specific proposal.", topic: "Document the Area flow.",
          candidate_references: [{ kind: "file", path: target }],
          evidence: {
            sourceSliceIds: [planningSlice.id], targetFiles: [target], nearbyPageIds: [],
            areaIds: planningSlice.areaIds, handoffs: [], evidenceHash: planningSlice.id,
            noveltyMatches: [],
          },
        }],
        scouts: [{
          sliceId: planningSlice.id, kind: planningSlice.kind,
          areaIds: planningSlice.areaIds, areaTitles: planningSlice.areaTitles,
          nearbyPages: planningSlice.nearbyPages, evidenceHash: planningSlice.id,
          candidates: [], handoffs: [],
        }],
        slices: [planningSlice],
        forcedParent: planningSlice.areaIds[0],
      });
    }
    deps.listPages = async () => [existing];
    deps.buildCoverageGraph = async () => currentGraph;

    await startPlanning({
      cwd, wikiDir, agentId: "fake", intent: { kind: "area", slug: "area" }, pageBudget: 24,
    }, deps);

    expect(getState(cwd).phase).toBe("review");
    expect(getState(cwd).draftPages.map((page) => page.title)).toEqual(["Authentication request path"]);
    expect(getState(cwd).scope).toMatchObject({ kind: "area", parentId: "AREA" });
    expect(calls).toHaveLength(0);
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

  describe("re-propose from error", () => {
    const wikiDirOf = (root: string) => join(root, ".codewiki");

    /** A run that has failed in `phase`, with `setError` recording it as the real API does. */
    async function failedRun(phase: "outlining" | "batching" | "categorizing") {
      deps.listPages = async () => [existing];
      await startPlanning({ cwd, wikiDir: wikiDirOf(cwd), agentId: "fake" }, deps);
      patchState(cwd, { phase });
      setError(cwd, "agent exited with code 1");
      expect(getState(cwd).errorPhase).toBe(phase);
    }

    it("is allowed when the outline pass failed — nothing was published yet", async () => {
      await failedRun("outlining");
      const before = calls.length;
      const result = await reproposePlanning({ cwd, wikiDir: wikiDirOf(cwd), agentId: "fake" }, deps);
      expect(result.ok).toBe(true);
      expect(getState(cwd).phase).toBe("outlining");
      expect(calls.length).toBe(before + 1);
    });

    it("is refused when the batch failed — approved pages are already on disk", async () => {
      await failedRun("batching");
      const before = calls.length;
      const result = await reproposePlanning({ cwd, wikiDir: wikiDirOf(cwd), agentId: "fake" }, deps);
      expect(result).toMatchObject({
        ok: false,
        error: { code: "conflict", message: expect.stringContaining('failed during "batching"') },
      });
      if (result.ok) throw new Error("unreachable");
      expect(result.error.message).toMatch(/already written to the wiki/);
      expect(result.error.message).toMatch(/Start over|Drift page/);
      // Refusal is inert: the run stays in `error` and no pipeline was spawned.
      expect(getState(cwd).phase).toBe("error");
      expect(calls.length).toBe(before);
    });

    it("is refused when Category reconciliation failed after publication", async () => {
      await failedRun("categorizing");
      const result = await reproposePlanning({ cwd, wikiDir: wikiDirOf(cwd), agentId: "fake" }, deps);
      expect(result).toMatchObject({
        ok: false,
        error: { code: "conflict", message: expect.stringContaining('failed during "categorizing"') },
      });
      expect(getState(cwd).phase).toBe("error");
    });

    it("falls back to the batch as evidence when the failed phase was never recorded", async () => {
      // A state carried across a dev hot reload predates `errorPhase`; a
      // non-empty batch is the same publication evidence the error view uses.
      deps.listPages = async () => [existing];
      await startPlanning({ cwd, wikiDir: wikiDirOf(cwd), agentId: "fake" }, deps);
      patchState(cwd, {
        phase: "error",
        errorPhase: undefined,
        errorMessage: "boom",
        batch: [
          { id: "P1", title: "P1", type: "flow", topic: "p1", status: "done", stdout: "", attempts: 1 },
        ],
      });
      const result = await reproposePlanning({ cwd, wikiDir: wikiDirOf(cwd), agentId: "fake" }, deps);
      expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    });
  });
});
