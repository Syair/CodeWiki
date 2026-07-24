import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent, type Agent } from "@/lib/agents";
import { WIKI_DIR } from "./read";
import {
  clearAbortController,
  getAbortController,
  getState,
  newAbortController,
  patchState,
  type DraftPage,
} from "./outline-state";
import type { RunPipelineOptions } from "./outline-run";
import type { StartBatchOptions } from "./outline-batch";
import type { CoverageGap, CoverageReport, CoverageGraph } from "./coverage";
import type { RoutingMap } from "./routing-map";
import {
  approveOutline,
  approveOutlineWithBacklog,
  cancelOutline,
  coveragePlanResult,
  editOutline,
  outlineSnapshot,
  reproposeOutline,
  retryOutlinePage,
  startAreaPlan,
  startCoveragePlan,
  startOutline,
  MAX_AREA_PLAN_TARGETS,
  DEFAULT_SCOUT_BUDGET,
  type OpResult,
  type OutlineOpDeps,
} from "./outline-ops";
import { DEFAULT_PAGE_BUDGET } from "./merge-run";
import { persistMergedProposals } from "./proposal-backlog";
import type { PlanningSlice } from "./planning-slices";

/** Build a minimal CoverageReport with the given gaps + derived totals. */
function coverageReport(gaps: CoverageGap[], documented = 5): CoverageReport {
  const mapped = gaps.filter((g) => g.tier === "mapped").length;
  const unmapped = gaps.filter((g) => g.tier === "unmapped").length;
  return {
    totals: { files: documented + mapped + unmapped, documented, mapped, unmapped },
    areas: [],
    files: [],
    gaps,
  };
}

const emptyMap: RoutingMap = {
  version: 1 as never,
  pages: [],
  byFile: {},
  bySymbol: {},
};

/** A CoverageGraph for the batch planner — report + (empty by default) graph inputs. */
function coverageGraph(gaps: CoverageGap[], documented = 5): CoverageGraph {
  return { report: coverageReport(gaps, documented), edges: [], map: emptyMap };
}

const areaStub = (id: string) => ({ id, slug: id, title: id.toUpperCase(), url: `/${id}` });

/** A gap attributed to an Area — so buildPlanningSlices mints an Area slice for it. */
const gapIn = (
  path: string,
  degree: number,
  areaId: string,
  tier: "unmapped" | "mapped" = "mapped",
): CoverageGap => ({ path, tier, degree, area: areaStub(areaId) });

const gap = (
  path: string,
  degree: number,
  tier: "unmapped" | "mapped" = "unmapped",
): CoverageGap => ({ path, tier, degree, area: null });

/**
 * The ops own what the seven /api/outline routes used to: phase guards, state
 * seeding, and the fire-and-forget spawn. They get a plain vitest surface — a
 * temp-dir `cwd` isolates the global store per test (as outline-run.test.ts
 * does), and the background runners are injected as synchronous recording fakes
 * so the spawn can't race teardown and we can assert it fired with the right
 * args without a CLI on PATH.
 */

type RetryArgs = {
  projectPath: string;
  pageId: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
};

function makeDeps(over: Partial<OutlineOpDeps> = {}) {
  const calls = {
    runPipeline: [] as RunPipelineOptions[],
    runBatch: [] as StartBatchOptions[],
    retryOnePage: [] as RetryArgs[],
  };
  const deps: OutlineOpDeps = {
    resolveAgent: () => ({ ok: true, agent: createFakeAgent({ respond: [] }) }),
    runPipeline: async (o) => {
      calls.runPipeline.push(o);
    },
    runBatch: async (o) => {
      calls.runBatch.push(o);
    },
    retryOnePage: async (o) => {
      calls.retryOnePage.push(o);
    },
    buildCoverage: async () => coverageReport([]),
    buildCoverageGraph: async () => coverageGraph([]),
    loadAreaOverview: async () => null,
    ...over,
  };
  return { deps, calls };
}

const errCode = (r: OpResult) => (r.ok ? null : r.error.code);

const draft = (id: string, over: Partial<DraftPage> = {}): DraftPage => ({
  id,
  origin: "agent",
  title: id.toUpperCase(),
  type: "module",
  purpose: "",
  topic: "topic",
  candidate_references: [],
  ...over,
});

describe("outline-ops", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "outline-ops-"));
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
  });
  afterEach(async () => {
    clearAbortController(cwd);
    await rm(cwd, { recursive: true, force: true });
  });

  describe("startOutline", () => {
    it("resets, moves to surveying, and fires the pipeline once", async () => {
      const { deps, calls } = makeDeps();
      const r = await startOutline({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("surveying");
      expect(getState(cwd).runAgent).toEqual({ id: "fake", model: null });
      expect(calls.runPipeline).toHaveLength(1);
      expect(calls.runPipeline[0]).toMatchObject({
        projectPath: cwd,
        existingPages: [],
        preparedRun: { kind: "bootstrap" },
      });
    });

    it("409s when a run is already in flight", async () => {
      patchState(cwd, { phase: "surveying" });
      const { deps, calls } = makeDeps();
      const r = await startOutline({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(errCode(r)).toBe("conflict");
      expect(calls.runPipeline).toHaveLength(0);
    });

    it("maps an unknown agent to not-found and an unavailable one to conflict", async () => {
      const unknown = makeDeps({
        resolveAgent: () => ({ ok: false, reason: "unknown", message: "no" }),
      });
      const unavailable = makeDeps({
        resolveAgent: () => ({ ok: false, reason: "unavailable", message: "no" }),
      });

      expect(errCode(await startOutline({ cwd, wikiDir, agentId: "x" }, unknown.deps))).toBe(
        "not-found",
      );
      expect(
        errCode(await startOutline({ cwd, wikiDir, agentId: "x" }, unavailable.deps)),
      ).toBe("conflict");
    });

    it("parks the run in error and 500s when listing existing pages fails", async () => {
      // wikiDir points at a regular file → listing throws ENOTDIR.
      const fileDir = join(cwd, "not-a-dir");
      await (await import("node:fs/promises")).writeFile(fileDir, "x", "utf8");
      const { deps, calls } = makeDeps();

      const r = await startOutline({ cwd, wikiDir: fileDir, agentId: "claude" }, deps);

      expect(errCode(r)).toBe("internal");
      expect(getState(cwd).phase).toBe("error");
      expect(calls.runPipeline).toHaveLength(0);
    });
  });

  describe("startCoveragePlan", () => {
    it("builds Area-diverse slices from live Coverage and snapshots the target scope (COD-94)", async () => {
      // Two gap-bearing Areas; degree order puts a.ts first.
      const gaps = [gapIn("src/a.ts", 9, "areaA", "unmapped"), gapIn("src/b.ts", 4, "areaB")];
      const { deps, calls } = makeDeps({ buildCoverageGraph: async () => coverageGraph(gaps, 5) });

      const r = await startCoveragePlan({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(r.ok).toBe(true);
      const scope = getState(cwd).coverageScope!;
      // Scope = the distinct seed gaps of the selected slices, in Gap-list order.
      expect(scope.targetFiles).toEqual(["src/a.ts", "src/b.ts"]);
      expect(scope.targetTiers).toEqual({ "src/a.ts": "unmapped", "src/b.ts": "mapped" });
      expect(scope.baseline).toEqual({ files: 7, documented: 5, mapped: 1, unmapped: 1 });
      // The pipeline runs a planning batch — Area slices, not a flat path list.
      expect(calls.runPipeline).toHaveLength(1);
      const batch = calls.runPipeline[0].preparedRun;
      expect(batch.kind).toBe("batch");
      if (batch.kind !== "batch") return;
      expect(batch.slices.map((s) => s.id).sort()).toEqual(["area:areaA", "area:areaB"]);
      expect(batch.pageBudget).toBe(DEFAULT_PAGE_BUDGET);
      expect(getState(cwd).phase).toBe("surveying"); // pre-transition before the fired pipeline runs
    });

    it("bounds the batch to the scout budget (a hub-heavy repo can't scout every Area at once)", async () => {
      // 5 gap-bearing Areas, scout budget 2 → only 2 slices scout this batch.
      const gaps = Array.from({ length: 5 }, (_, i) => gapIn(`src/f${i}.ts`, 10 - i, `area${i}`));
      const { deps, calls } = makeDeps({ buildCoverageGraph: async () => coverageGraph(gaps) });

      await startCoveragePlan({ cwd, wikiDir, agentId: "claude", scoutBudget: 2 }, deps);

      const batch = calls.runPipeline[0].preparedRun;
      expect(batch.kind).toBe("batch");
      if (batch.kind !== "batch") return;
      expect(batch.slices).toHaveLength(2);
      // Scope reflects only the scouted slices' gaps — the rest rotate to a later batch.
      expect(getState(cwd).coverageScope!.targetFiles).toHaveLength(2);
    });

    it("defaults the scout budget when unspecified", async () => {
      const gaps = [gapIn("src/a.ts", 3, "areaA")];
      const { deps } = makeDeps({ buildCoverageGraph: async () => coverageGraph(gaps) });
      await startCoveragePlan({ cwd, wikiDir, agentId: "claude" }, deps);
      // One Area, so one slice regardless — asserting the default path doesn't throw.
      expect(getState(cwd).coverageScope!.targetFiles).toEqual(["src/a.ts"]);
      expect(DEFAULT_SCOUT_BUDGET).toBeGreaterThan(0);
    });

    it("400s a non-positive or non-integer budget before touching state", async () => {
      const { deps, calls } = makeDeps();
      expect(
        errCode(await startCoveragePlan({ cwd, wikiDir, agentId: "c", scoutBudget: 0 }, deps)),
      ).toBe("bad-request");
      expect(
        errCode(await startCoveragePlan({ cwd, wikiDir, agentId: "c", pageBudget: 1.5 }, deps)),
      ).toBe("bad-request");
      expect(getState(cwd).phase).toBe("idle"); // never mutated
      expect(calls.runPipeline).toHaveLength(0);
    });

    it("400s and unwinds to idle when Coverage has no gaps", async () => {
      const { deps, calls } = makeDeps({ buildCoverageGraph: async () => coverageGraph([]) });

      const r = await startCoveragePlan({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(errCode(r)).toBe("bad-request");
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).coverageScope).toBeUndefined();
      expect(calls.runPipeline).toHaveLength(0);
    });

    it("parks the run in error and 500s when Coverage computation throws", async () => {
      const { deps, calls } = makeDeps({
        buildCoverageGraph: async () => {
          throw new Error("no git repo");
        },
      });

      const r = await startCoveragePlan({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(errCode(r)).toBe("internal");
      expect(getState(cwd).phase).toBe("error");
      expect(calls.runPipeline).toHaveLength(0);
    });

    it("409s when a run is already in flight", async () => {
      patchState(cwd, { phase: "review" });
      const { deps, calls } = makeDeps({
        buildCoverageGraph: async () => coverageGraph([gapIn("src/a.ts", 1, "areaA")]),
      });

      const r = await startCoveragePlan({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(errCode(r)).toBe("conflict");
      expect(calls.runPipeline).toHaveLength(0);
    });
  });

  describe("startAreaPlan", () => {
    const overview = {
      id: "area-1",
      title: "Auth",
      files: ["src/a.ts", "src/b.ts", "src/doc.ts"],
    };

    it("resolves the Area, scopes to its non-documented files, sets parent, fires pipeline", async () => {
      const { deps, calls } = makeDeps({
        loadAreaOverview: async () => overview,
        // a.ts is a gap in the Area; z.ts is a gap outside it; b/doc are documented.
        buildCoverage: async () =>
          coverageReport([gap("src/a.ts", 5, "mapped"), gap("src/z.ts", 9, "unmapped")]),
      });

      const r = await startAreaPlan({ cwd, wikiDir, agentId: "claude", slug: "auth" }, deps);

      expect(r.ok).toBe(true);
      const s = getState(cwd);
      expect(s.coverageScope!.targetFiles).toEqual(["src/a.ts"]);
      expect(s.areaPlan).toEqual({
        parentId: "area-1",
        overviewSlug: "auth",
        areaTitle: "Auth",
      });
      expect(calls.runPipeline).toHaveLength(1);
      // COD-94: the pipeline receives the *exact* measured target set, not just
      // the slug — so downstream can't re-derive a different (or re-sorted) scope.
      expect(calls.runPipeline[0].preparedRun.kind).toBe("area");
    });

    it("degree-caps the target set and stores the capped list into the scope (COD-94)", async () => {
      // 45 gap files, all in the Area, descending degree. The cap keeps the top
      // MAX_AREA_PLAN_TARGETS by degree — never a lexicographic slice.
      const many = Array.from({ length: 45 }, (_, i) =>
        gap(`src/f${String(i).padStart(2, "0")}.ts`, 1000 - i, "mapped"),
      );
      const areaFiles = many.map((g) => g.path);
      const { deps, calls } = makeDeps({
        loadAreaOverview: async () => ({ id: "area-1", title: "Big", files: areaFiles }),
        buildCoverage: async () => coverageReport(many),
      });

      const r = await startAreaPlan({ cwd, wikiDir, agentId: "claude", slug: "big" }, deps);
      expect(r.ok).toBe(true);

      const scope = getState(cwd).coverageScope!;
      expect(scope.targetFiles).toHaveLength(MAX_AREA_PLAN_TARGETS);
      // Highest-degree gap kept, lowest-degree gaps dropped — by degree, not path.
      expect(scope.targetFiles[0]).toBe("src/f00.ts");
      expect(scope.targetFiles).not.toContain("src/f44.ts");
      expect(calls.runPipeline[0].preparedRun.kind).toBe("area");
    });

    it("404s when the slug isn't an Area overview", async () => {
      const { deps, calls } = makeDeps({ loadAreaOverview: async () => null });
      const r = await startAreaPlan({ cwd, wikiDir, agentId: "c", slug: "nope" }, deps);
      expect(errCode(r)).toBe("not-found");
      expect(getState(cwd).phase).toBe("idle"); // never mutated
      expect(calls.runPipeline).toHaveLength(0);
    });

    it("400s and unwinds to idle when the Area is fully documented", async () => {
      const { deps, calls } = makeDeps({
        loadAreaOverview: async () => ({ id: "area-1", title: "Auth", files: ["src/a.ts"] }),
        buildCoverage: async () => coverageReport([gap("src/other.ts", 1, "unmapped")]),
      });
      const r = await startAreaPlan({ cwd, wikiDir, agentId: "c", slug: "auth" }, deps);
      expect(errCode(r)).toBe("bad-request");
      expect(getState(cwd).phase).toBe("idle");
      expect(calls.runPipeline).toHaveLength(0);
    });

    it("409s when a run is already in flight", async () => {
      patchState(cwd, { phase: "review" });
      const { deps, calls } = makeDeps({
        loadAreaOverview: async () => overview,
        buildCoverage: async () => coverageReport([gap("src/a.ts", 1, "mapped")]),
      });
      const r = await startAreaPlan({ cwd, wikiDir, agentId: "c", slug: "auth" }, deps);
      expect(errCode(r)).toBe("conflict");
      expect(calls.runPipeline).toHaveLength(0);
    });
  });

  describe("reproposeOutline", () => {
    it("re-rolls only the outline pass from review", () => {
      patchState(cwd, { phase: "review", surveyMarkdown: "# S", draftPages: [draft("a")] });
      const { deps, calls } = makeDeps();

      const r = reproposeOutline({ cwd, wikiDir, agentId: "claude" }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("outlining");
      expect(getState(cwd).runAgent).toEqual({ id: "fake", model: null });
      expect(getState(cwd).draftPages).toEqual([]); // prior draft wiped
      expect(calls.runPipeline[0]).toMatchObject({ reuseSurvey: true });
    });

    it("409s without survey markdown, and from a non-review/error phase", () => {
      patchState(cwd, { phase: "review", surveyMarkdown: "" });
      expect(errCode(reproposeOutline({ cwd, wikiDir, agentId: "c" }, makeDeps().deps))).toBe(
        "conflict",
      );

      patchState(cwd, { phase: "idle", surveyMarkdown: "# S" });
      expect(errCode(reproposeOutline({ cwd, wikiDir, agentId: "c" }, makeDeps().deps))).toBe(
        "conflict",
      );
    });
  });

  describe("approveOutline", () => {
    it("seeds the selected pages, moves to batching, fires the runner", () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a"), draft("b")] });
      const { deps, calls } = makeDeps();

      const r = approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("batching");
      expect(getState(cwd).batch.map((p) => p.id)).toEqual(["a"]);
      expect(getState(cwd).batch[0].status).toBe("queued");
      expect(calls.runBatch).toHaveLength(1);
      // Records the resolved agent + model so the generation view can name it.
      expect(getState(cwd).runAgent).toEqual({ id: "fake", model: null });
    });

    it("launches bounded scout-ahead after foreground generation starts", () => {
      const aheadSlice = {
        id: "community:next.ts",
        kind: "area" as const,
        seedGaps: ["next.ts"],
        contextFiles: [],
        edges: [],
        areaIds: [],
        areaTitles: ["Next"],
        nearbyPages: [],
        priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
      };
      const order: string[] = [];
      const generation = new Promise<void>(() => {});
      const { deps } = makeDeps({
        runBatch: () => {
          order.push("generation");
          return generation;
        },
        runScoutAhead: async (input) => {
          order.push("scout-ahead");
          expect(input.generation).toBe(generation);
        },
      });
      patchState(cwd, {
        phase: "review",
        draftPages: [draft("a")],
        preparedRun: {
          kind: "batch",
          slices: [],
          aheadSlices: [aheadSlice],
          pageBudget: 8,
          brief: { pages: [], totalPages: 0, includedPages: 0, truncated: false, text: "{}" },
          map: emptyMap,
        },
      });

      const result = approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

      expect(result.ok).toBe(true);
      expect(order).toEqual(["generation", "scout-ahead"]);
    });

    it("stamps the Area overview id as parent on seeded pages for an Area plan (COD-71)", () => {
      patchState(cwd, {
        phase: "review",
        draftPages: [draft("a"), draft("b")],
        scope: {
          kind: "area",
          parentId: "area-1",
          overviewSlug: "auth",
          areaTitle: "Auth",
          partitionDrift: false,
          coverage: {
            targetFiles: [],
            targetTiers: {},
            baseline: { files: 0, documented: 0, mapped: 0, unmapped: 0 },
            limit: 0,
            capturedAt: "2026-01-01T00:00:00.000Z",
          },
          batch: {
            slicesAnalyzed: 0,
            areasAnalyzed: 1,
            gapsConsidered: 0,
            targetAreas: {},
          },
        },
      });
      approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a", "b"] }, makeDeps().deps);
      expect(getState(cwd).batch.every((p) => p.parent === "area-1")).toBe(true);
    });

    it("leaves parent unset for an ordinary (non-Area) plan", () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, makeDeps().deps);
      expect(getState(cwd).batch[0].parent).toBeUndefined();
    });

    it("400s when no selected id matches a draft page", () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      const { deps, calls } = makeDeps();
      const r = approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["zzz"] }, deps);

      expect(errCode(r)).toBe("bad-request");
      expect(calls.runBatch).toHaveLength(0);
    });

    it("409s outside review", () => {
      patchState(cwd, { phase: "idle", draftPages: [draft("a")] });
      expect(
        errCode(approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, makeDeps().deps)),
      ).toBe("conflict");
    });

    it("blocks approval when a ready backlog proposal becomes stale during review", async () => {
      const planningSlice: PlanningSlice = {
        id: "community:src/a.ts", kind: "area", seedGaps: ["src/a.ts"], contextFiles: [],
        edges: [], areaIds: [], areaTitles: ["Unmapped"], nearbyPages: [],
        priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
      };
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
      const [proposal] = await persistMergedProposals({
        cwd, wikiDir,
        proposals: [{
          title: "Authentication request path", type: "flow", purpose: "Document auth.",
          topic: "Document authentication.",
          candidate_references: [{ kind: "file", path: "src/a.ts" }],
          evidence: {
            sourceSliceIds: [planningSlice.id], targetFiles: ["src/a.ts"], nearbyPageIds: [],
            areaIds: [], handoffs: [], evidenceHash: "auth-ready", noveltyMatches: [],
          },
        }],
        scouts: [{
          sliceId: planningSlice.id, kind: "area", areaIds: [], areaTitles: ["Unmapped"],
          nearbyPages: [], evidenceHash: "auth-scout", candidates: [], handoffs: [],
        }],
        slices: [planningSlice],
      });
      patchState(cwd, {
        phase: "review",
        draftPages: [proposal],
        preparedRun: {
          kind: "batch", slices: [planningSlice], pageBudget: 8,
          brief: { pages: [], totalPages: 0, includedPages: 0, truncated: false, text: "{}" },
          map: emptyMap,
        },
      });
      await writeFile(join(cwd, "src/a.ts"), "export const a = 2;", "utf8");
      const { deps, calls } = makeDeps({
        buildCoverageGraph: async () => coverageGraph([gap("src/a.ts", 1)]),
      });

      const result = await approveOutlineWithBacklog(
        { cwd, wikiDir, agentId: "c", pageIds: [proposal.id] },
        deps,
      );

      expect(errCode(result)).toBe("conflict");
      expect(getState(cwd).phase).toBe("review");
      expect(calls.runBatch).toHaveLength(0);
    });
  });

  describe("retryOutlinePage", () => {
    const failed = {
      id: "p",
      title: "P",
      type: "module" as const,
      topic: "t",
      status: "failed" as const,
      stdout: "",
      attempts: 1,
    };

    it("re-runs a failed page from summary", () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      const { deps, calls } = makeDeps();

      const r = retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      expect(calls.retryOnePage[0]).toMatchObject({ pageId: "p" });
    });

    it("leaves the live batch controller alone when retrying mid-batch", () => {
      // The one-click path: a row failed under ADR-0011 partial-failure-continue
      // while the rest of the batch is still generating. runBatch closed over
      // this controller and threads its signal into every in-flight generatePage,
      // so replacing it here would SIGTERM every running page and drop the queue.
      patchState(cwd, {
        phase: "batching",
        batch: [failed, { ...failed, id: "live", status: "running" }],
      });
      const controller = newAbortController(cwd);
      const { deps, calls } = makeDeps();

      const r = retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      expect(calls.retryOnePage[0]).toMatchObject({ pageId: "p" });
      expect(controller.signal.aborted).toBe(false);
      expect(getAbortController(cwd)).toBe(controller);
    });

    it("mints a fresh controller when the previous run was cancelled", () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      const cancelled = newAbortController(cwd);
      cancelled.abort();

      retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps);

      // Otherwise the retry would inherit an already-aborted signal and die on
      // its first agent call.
      expect(getAbortController(cwd)).not.toBe(cancelled);
      expect(getAbortController(cwd)?.signal.aborted).toBe(false);
    });

    it("404s an unknown page and 409s a non-failed page or wrong phase", () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      expect(
        errCode(retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "ghost" }, makeDeps().deps)),
      ).toBe("not-found");

      patchState(cwd, { phase: "summary", batch: [{ ...failed, status: "done" }] });
      expect(
        errCode(retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps)),
      ).toBe("conflict");

      patchState(cwd, { phase: "review", batch: [failed] });
      expect(
        errCode(retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps)),
      ).toBe("conflict");
    });
  });

  describe("editOutline", () => {
    beforeEach(() => {
      patchState(cwd, { phase: "review", draftPages: [draft("a", { title: "Old" })] });
    });

    it("renames, updates, adds, and deletes draft pages", () => {
      expect(editOutline({ cwd, action: { op: "rename", id: "a", title: "New" } }).ok).toBe(true);
      expect(getState(cwd).draftPages[0].title).toBe("New");

      editOutline({ cwd, action: { op: "update", id: "a", purpose: "why", type: "flow" } });
      expect(getState(cwd).draftPages[0]).toMatchObject({ purpose: "why", type: "flow" });

      editOutline({
        cwd,
        action: { op: "add", title: "Added", type: "module", topic: "t", purpose: "" },
      });
      expect(getState(cwd).draftPages.map((p) => p.title)).toContain("Added");

      editOutline({ cwd, action: { op: "delete", id: "a" } });
      expect(getState(cwd).draftPages.find((p) => p.id === "a")).toBeUndefined();
    });

    it("404s editing a missing page and 409s outside review", () => {
      expect(
        errCode(editOutline({ cwd, action: { op: "rename", id: "ghost", title: "X" } })),
      ).toBe("not-found");

      patchState(cwd, { phase: "idle" });
      expect(errCode(editOutline({ cwd, action: { op: "delete", id: "a" } }))).toBe("conflict");
    });
  });

  describe("cancelOutline", () => {
    it("aborts an in-flight survey/outline into error", () => {
      patchState(cwd, { phase: "surveying" });
      const r = cancelOutline({ cwd });
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("error");
      expect(getState(cwd).errorMessage).toBe("Cancelled");
    });

    it("discards the draft from review back to idle", () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      cancelOutline({ cwd });
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).draftPages).toEqual([]);
    });

    it("fails queued/running pages and lands on summary from batching", () => {
      patchState(cwd, {
        phase: "batching",
        batch: [
          { id: "a", title: "A", type: "module", topic: "t", status: "running", stdout: "", attempts: 1 },
          { id: "b", title: "B", type: "module", topic: "t", status: "done", stdout: "", attempts: 1, slug: "b" },
        ],
      });
      cancelOutline({ cwd });
      const s = getState(cwd);
      expect(s.phase).toBe("summary");
      expect(s.batch.find((p) => p.id === "a")!.status).toBe("failed");
      expect(s.batch.find((p) => p.id === "b")!.status).toBe("done"); // already-done untouched
    });

    it("clears a completed run back to idle", () => {
      patchState(cwd, {
        phase: "summary",
        batch: [
          {
            id: "a",
            title: "A",
            type: "module",
            topic: "t",
            status: "done",
            stdout: "",
            attempts: 1,
            slug: "a",
          },
        ],
        doneRedirectSlug: "a",
      });
      const r = cancelOutline({ cwd });
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).batch).toEqual([]);
      expect(getState(cwd).doneRedirectSlug).toBeUndefined();
    });

    it("clears an errored run back to idle", () => {
      patchState(cwd, { phase: "error", errorMessage: "boom" });
      cancelOutline({ cwd });
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).errorMessage).toBeUndefined();
    });

    it("is a no-op when already idle", () => {
      const r = cancelOutline({ cwd }); // fresh state = idle
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("idle");
    });
  });

  describe("outlineSnapshot", () => {
    it("returns the current state", () => {
      patchState(cwd, { phase: "review" });
      expect(outlineSnapshot({ cwd }).phase).toBe("review");
    });

    it("keeps the server-only preparedRun out of every op's snapshot", () => {
      // preparedRun carries a whole RoutingMap plus the Planning Brief text —
      // server-only input for scope-aware Re-propose, and half a megabyte the
      // routes would otherwise serialize to the browser on every edit/approve.
      const preparedRun = {
        kind: "batch" as const,
        slices: [],
        pageBudget: 8,
        brief: { pages: [], totalPages: 0, includedPages: 0, truncated: false, text: "{}" },
        map: emptyMap,
      };
      patchState(cwd, { phase: "review", draftPages: [draft("a")], preparedRun });

      const edited = editOutline({ cwd, action: { op: "rename", id: "a", title: "New" } });
      expect(edited.ok).toBe(true);
      if (!edited.ok) return;
      expect(Object.keys(edited.snapshot)).not.toContain("preparedRun");

      const approved = approveOutline(
        { cwd, wikiDir, agentId: "c", pageIds: ["a"] },
        makeDeps().deps,
      );
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(Object.keys(approved.snapshot)).not.toContain("preparedRun");
      expect(Object.keys(outlineSnapshot({ cwd }))).not.toContain("preparedRun");
      // Redacted at the seam only — the server still holds it for Re-propose.
      expect(getState(cwd).preparedRun).toBe(preparedRun);
    });

    it("keeps the server-only runId out of every op's snapshot", () => {
      // runId is the other server-only field. It is the reason the redaction
      // has to live in one place: `OutlineStateSnapshot` is an `Omit`, and a
      // value carrying an extra property is still assignable to an `Omit` type,
      // so a second hand-rolled redaction that stripped only `preparedRun`
      // would typecheck while leaking this. It did, until it was single-homed.
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });

      const edited = editOutline({ cwd, action: { op: "rename", id: "a", title: "New" } });
      expect(edited.ok).toBe(true);
      if (!edited.ok) return;
      expect(Object.keys(edited.snapshot)).not.toContain("runId");

      const approved = approveOutline(
        { cwd, wikiDir, agentId: "c", pageIds: ["a"] },
        makeDeps().deps,
      );
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(Object.keys(approved.snapshot)).not.toContain("runId");
      expect(Object.keys(outlineSnapshot({ cwd }))).not.toContain("runId");
      // Still there server-side — stale runners compare against it.
      expect(typeof getState(cwd).runId).toBe("number");
    });
  });

  describe("coveragePlanResult", () => {
    const scope = {
      targetFiles: ["src/a.ts", "src/b.ts"],
      targetTiers: { "src/a.ts": "unmapped" as const, "src/b.ts": "unmapped" as const },
      baseline: { files: 4, documented: 1, mapped: 0, unmapped: 2 },
      limit: 2,
      capturedAt: "2026-07-11T00:00:00.000Z",
    };
    // Fresh report: a.ts got documented, b.ts did not; universe unchanged (4).
    const fresh: CoverageReport = {
      totals: { files: 4, documented: 2, mapped: 0, unmapped: 2 },
      areas: [],
      files: [
        { path: "src/a.ts", tier: "documented", documentedBy: [], area: null },
        { path: "src/b.ts", tier: "unmapped", documentedBy: [], area: null },
        { path: "src/c.ts", tier: "documented", documentedBy: [], area: null },
        { path: "src/d.ts", tier: "unmapped", documentedBy: [], area: null },
      ],
      gaps: [],
    };

    it("diffs a fresh live recompute against the snapshotted baseline", async () => {
      patchState(cwd, { phase: "summary", coverageScope: scope });
      const { deps } = makeDeps({ buildCoverage: async () => fresh });

      const r = await coveragePlanResult({ cwd, wikiDir }, deps);

      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.result.closed).toEqual(["src/a.ts"]);
      expect(r.result.remaining).toEqual(["src/b.ts"]);
      expect(r.result.before).toBe(1);
      expect(r.result.after).toBe(2);
      expect(r.result.universeChanged).toBe(false);
    });

    it("400s when the run wasn't launched from Coverage", async () => {
      patchState(cwd, { phase: "summary" }); // no coverageScope
      const { deps } = makeDeps({ buildCoverage: async () => fresh });
      const r = await coveragePlanResult({ cwd, wikiDir }, deps);
      expect(errCode(r as OpResult)).toBe("bad-request");
    });

    it("500s when the live recompute throws", async () => {
      patchState(cwd, { phase: "summary", coverageScope: scope });
      const { deps } = makeDeps({
        buildCoverage: async () => {
          throw new Error("walk failed");
        },
      });
      const r = await coveragePlanResult({ cwd, wikiDir }, deps);
      expect(errCode(r as OpResult)).toBe("internal");
    });
  });
});
