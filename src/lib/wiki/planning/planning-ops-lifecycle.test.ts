// Never consult machine credentials/settings from a unit test.
vi.mock("@/lib/decisions/store", async () => {
  const { DEFAULT_DECISION_SETTINGS } = await import("@/lib/decisions/settings");
  return { readDecisionSettings: async () => DEFAULT_DECISION_SETTINGS, recordDecisionReview: async () => {} };
});
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Agent } from "@/lib/agents/agent";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import {
  clearOutlineStates,
  getAbortController,
  getState,
  newAbortController,
  patchState,
  type DraftPage,
} from "./outline-state";
import type { StartBatchOptions } from "./outline-batch";
import type { CoverageGap, CoverageReport, CoverageGraph } from "@/lib/wiki/coverage/coverage";
import type { RoutingMap } from "@/lib/wiki/store/routing-map";
import {
  approveOutlineWithBacklog,
  cancelOutlineWithThroughput,
  coveragePlanResult,
  editOutline,
  retryOutlineCategorization,
  retryOutlinePage,
  type PlanningLifecycleDeps,
  type PlanningResult,
} from "./planning-ops";
import { publicSnapshot } from "./outline-state";
import { persistMergedProposals } from "./proposal-backlog";
import type { PlanningSlice } from "./planning-slices";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";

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

const gap = (
  path: string,
  degree: number,
  tier: "unmapped" | "mapped" = "unmapped",
): CoverageGap => ({ path, tier, degree, betweenness: 0, bridge: false, area: null });

/**
 * The ops own the phase guards, state seeding, and the fire-and-forget spawn
 * behind the /api/outline routes. They get a plain vitest surface — a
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

type CategorizeArgs = Parameters<PlanningLifecycleDeps["runCategorization"]>[0];

function makeDeps(over: Partial<PlanningLifecycleDeps> = {}) {
  const calls = {
    runBatch: [] as StartBatchOptions[],
    retryOnePage: [] as RetryArgs[],
    runCategorization: [] as CategorizeArgs[],
  };
  const deps: PlanningLifecycleDeps = {
    resolveAgent: async () => ({ ok: true, agent: createFakeAgent({ respond: [] }) }),
    runBatch: async (o) => {
      calls.runBatch.push(o);
    },
    retryOnePage: async (o) => {
      calls.retryOnePage.push(o);
    },
    buildCoverage: async () => coverageReport([]),
    buildCoverageGraph: async () => coverageGraph([]),
    runCategorization: async (o) => {
      calls.runCategorization.push(o);
      return {
        ok: true,
        stamped: [],
        rebalance: { ok: true, status: "skipped-small", pageCount: 1 },
      };
    },
    ...over,
  };
  return { deps, calls };
}

const errCode = (r: PlanningResult) => (r.ok ? null : r.error.code);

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

describe("Planning lifecycle ops", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    cwd = await scratchDir("outline-ops-");
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
  });
  afterEach(async () => {
    clearOutlineStates(cwd);
    await rm(cwd, { recursive: true, force: true });
  });

  describe("approveOutlineWithBacklog", () => {
    it.each(["rename", "delete", "replace", "late"] as const)("queues nothing when the reviewed drafts change (%s)", async change => {
      const original = [draft("a"), draft("b")];
      patchState(cwd, { phase: "review", draftPages: original });
      const reviewRevision = publicSnapshot(cwd).reviewRevision!;
      const mutate = () => {
        if (change === "replace") newAbortController(cwd);
        else patchState(cwd, { draftPages: change === "delete" ? [draft("a")] : [draft("a", { title: "Unseen" }), draft("b")] });
      };
      if (change !== "late") mutate();
      const { deps, calls } = makeDeps({
        resolveAgent: async () => {
          if (change === "late") mutate();
          return { ok: true, agent: createFakeAgent({ respond: [] }) };
        },
      });
      const result = await approveOutlineWithBacklog({
        authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a", "b"], reviewRevision,
      }, deps);
      expect(errCode(result)).toBe("conflict");
      expect(calls.runBatch).toHaveLength(0);
      expect(getState(cwd).batch).toEqual([]);
      expect(getState(cwd).phase).toBe("review");
    });

    it("rejects stale edits, duplicates and unknown ids even alongside valid ones", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      const old = publicSnapshot(cwd).reviewRevision!;
      const rename = (title: string) => editOutline({ cwd, reviewRevision: old, action: { op: "rename", id: "a", title } });
      expect(rename("First").ok).toBe(true);
      expect(errCode(rename("Second"))).toBe("conflict");
      expect(getState(cwd).draftPages[0].title).toBe("First");
      const { deps, calls } = makeDeps();
      for (const pageIds of [["a", "a"], ["a", "unknown"]]) {
        const result = await approveOutlineWithBacklog({
          authority: "human", cwd, wikiDir, agentId: "c", pageIds, reviewRevision: publicSnapshot(cwd).reviewRevision!,
        }, deps);
        expect(errCode(result)).toBe("bad-request");
      }
      expect(calls.runBatch).toHaveLength(0);
    });

    it("seeds the selected pages, moves to batching, fires the runner", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a"), draft("b")] });
      const { deps, calls } = makeDeps();

      const r = await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "direct", cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("batching");
      expect(getState(cwd).batch.map((p) => p.id)).toEqual(["a"]);
      expect(getState(cwd).batch[0].status).toBe("queued");
      expect(calls.runBatch).toHaveLength(1);
      // The batch acts for whoever the transport said approved it.
      expect(calls.runBatch[0].authority).toBe("direct");
      // Records the resolved agent + model so the generation view can name it.
      expect(getState(cwd).runAgent).toEqual({
        id: "fake",
        model: null,
        effort: null,
      });
    });

    it("launches bounded scout-ahead after foreground generation starts", async () => {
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

      const result = await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

      expect(result.ok).toBe(true);
      expect(order).toEqual(["generation", "scout-ahead"]);
    });

    it("stamps the Area overview id as parent on seeded pages for an Area plan (COD-71)", async () => {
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
      await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a", "b"] }, makeDeps().deps);
      expect(getState(cwd).batch.every((p) => p.parent === "area-1")).toBe(true);
    });

    it("leaves parent unset for an ordinary (non-Area) plan", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a"] }, makeDeps().deps);
      expect(getState(cwd).batch[0].parent).toBeUndefined();
    });

    it("400s when no selected id matches a draft page", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      const { deps, calls } = makeDeps();
      const r = await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["zzz"] }, deps);

      expect(errCode(r)).toBe("bad-request");
      expect(calls.runBatch).toHaveLength(0);
    });

    it("409s outside review", async () => {
      patchState(cwd, { phase: "idle", draftPages: [draft("a")] });
      expect(
        errCode(await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a"] }, makeDeps().deps)),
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
        { reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: [proposal.id] },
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

    it("re-runs a failed page from summary", async () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      const { deps, calls } = makeDeps();

      const r = await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      expect(calls.retryOnePage[0]).toMatchObject({ pageId: "p" });
    });

    it("leaves the live batch controller alone when retrying mid-batch", async () => {
      // The one-click path: a row failed under partial-failure-continue
      // while the rest of the batch is still generating. runBatch closed over
      // this controller and threads its signal into every in-flight generatePage,
      // so replacing it here would SIGTERM every running page and drop the queue.
      patchState(cwd, {
        phase: "batching",
        batch: [failed, { ...failed, id: "live", status: "running" }],
      });
      const controller = newAbortController(cwd);
      const { deps, calls } = makeDeps();

      const r = await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      expect(calls.retryOnePage[0]).toMatchObject({ pageId: "p" });
      expect(controller.signal.aborted).toBe(false);
      expect(getAbortController(cwd)).toBe(controller);
    });

    it("mints a fresh controller when the previous run was cancelled", async () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      const cancelled = newAbortController(cwd);
      cancelled.abort();

      await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps);

      // Otherwise the retry would inherit an already-aborted signal and die on
      // its first agent call.
      expect(getAbortController(cwd)).not.toBe(cancelled);
      expect(getAbortController(cwd)?.signal.aborted).toBe(false);
    });

    it("does not supersede or abort the scout-ahead lane when re-tokening", async () => {
      // The speculative lane is launched at approval and outlives the
      // foreground batch by design. A retry from `summary` used to renew the
      // project's token — aborting the outgoing one and bumping the run
      // identity — which SIGTERMs whatever still holds it and un-owns the
      // lane's telemetry (`ownedBy(runId)`) mid-flight.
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
      let lane: AbortController | undefined;
      let laneRunId: number | undefined;
      const { deps } = makeDeps({
        runBatch: () => new Promise<void>(() => {}),
        runScoutAhead: async () => {
          // Stand in for the real lane (`scout-ahead.ts`): its own token for
          // the speculation, plus the run identity it started under — which is
          // what `ownedBy(runId)` meters it against and what `renew` moved.
          laneRunId = getState(cwd).runId;
          lane = new AbortController();
          await new Promise<void>(() => {});
        },
      });
      patchState(cwd, {
        phase: "review",
        draftPages: [draft("p")],
        preparedRun: {
          kind: "batch",
          slices: [],
          aheadSlices: [aheadSlice],
          pageBudget: 8,
          brief: { pages: [], totalPages: 0, includedPages: 0, truncated: false, text: "{}" },
          map: emptyMap,
        },
      });
      await approveOutlineWithBacklog({ reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["p"] }, deps);
      expect(lane).toBeDefined();

      // A spent project token with the lane still speculating: the state a
      // retry sees once the foreground batch's token has been aborted.
      getAbortController(cwd)!.abort();
      patchState(cwd, { phase: "summary", batch: [{ ...failed, id: "p" }] });

      const r = await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      // The retry got a usable token…
      expect(getAbortController(cwd)?.signal.aborted).toBe(false);
      // …without aborting the speculative lane or superseding the identity it
      // is metered and gated against.
      expect(lane!.signal.aborted).toBe(false);
      expect(getState(cwd).runId).toBe(laneRunId);
    });

    it("404s an unknown page and 409s a non-failed page or wrong phase", async () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      expect(
        errCode(await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "ghost" }, makeDeps().deps)),
      ).toBe("not-found");

      patchState(cwd, { phase: "summary", batch: [{ ...failed, status: "done" }] });
      expect(
        errCode(await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps)),
      ).toBe("conflict");

      patchState(cwd, { phase: "review", batch: [failed] });
      expect(
        errCode(await retryOutlinePage({ authority: "human", cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps)),
      ).toBe("conflict");
    });
  });

  describe("retryOutlineCategorization", () => {
    const done = {
      id: "p",
      title: "P",
      type: "overview" as const,
      topic: "t",
      status: "done" as const,
      stdout: "",
      attempts: 1,
      slug: "p",
    };

    /** A run that finished with its Pages on disk but nothing shelved. */
    const unshelved = () =>
      patchState(cwd, {
        phase: "summary",
        batch: [done],
        categoryError: "Categorizing agent exited with code 1: API Error: 529 Overloaded",
        doneRedirectSlug: "p",
      });

    it("re-runs the pass and clears the notice", async () => {
      unshelved();
      const { deps } = makeDeps({
        runCategorization: async () => ({
          ok: true,
          stamped: [],
          rebalance: {
            ok: true,
            status: "applied",
            created: [{ id: "C1", slug: "coverage-planning", title: "Coverage & planning" }],
            reused: [],
            dissolved: [],
          },
        }),
      });

      const r = await retryOutlineCategorization({ authority: "human", cwd, wikiDir, agentId: "c" }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).categoryError).toBeUndefined();
      // The new shelf becomes the "Back to wiki" landing, as on a first pass.
      expect(getState(cwd).doneRedirectSlug).toBe("coverage-planning");
      // The run stays terminal — a finished run must not go live again.
      expect(getState(cwd).phase).toBe("summary");
    });

    it("runs the whole operation, not just the rollup", async () => {
      unshelved();
      const { deps, calls } = makeDeps();

      await retryOutlineCategorization({ authority: "direct", cwd, wikiDir, agentId: "c" }, deps);

      // The git precondition and the role stamping are as load-bearing on a
      // retry as on the first pass, so the operation is the unit re-run.
      expect(calls.runCategorization).toHaveLength(1);
      expect(calls.runCategorization[0]).toMatchObject({ cwd, wikiDir, authority: "direct" });
    });

    it("keeps a skipped-small pass as success and still clears the notice", async () => {
      unshelved();
      const { deps } = makeDeps();

      const r = await retryOutlineCategorization({ authority: "human", cwd, wikiDir, agentId: "c" }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).categoryError).toBeUndefined();
      // No shelf was minted, so the landing is left where the batch put it.
      expect(getState(cwd).doneRedirectSlug).toBe("p");
    });

    it("records the new reason when the pass fails again", async () => {
      unshelved();
      const { deps } = makeDeps({
        runCategorization: async () => ({
          ok: true,
          stamped: [],
          rebalance: { ok: false, error: "Categorizing agent exited with code 1: still busy" },
        }),
      });

      const r = await retryOutlineCategorization({ authority: "human", cwd, wikiDir, agentId: "c" }, deps);

      expect(errCode(r)).toBe("conflict");
      expect(getState(cwd).categoryError).toContain("still busy");
    });

    it("reports the git precondition rather than throwing", async () => {
      unshelved();
      const { deps } = makeDeps({
        runCategorization: async () => ({
          ok: false,
          reason: "no-git",
          message: "Categorization requires a git repository with a HEAD commit",
        }),
      });

      expect(errCode(await retryOutlineCategorization({ authority: "human", cwd, wikiDir, agentId: "c" }, deps))).toBe(
        "conflict",
      );
      expect(getState(cwd).categoryError).toContain("requires a git repository");
    });

    it("records a crash as the reason instead of losing it", async () => {
      unshelved();
      const { deps } = makeDeps({
        runCategorization: async () => {
          throw new Error("wiki is busy");
        },
      });

      expect(errCode(await retryOutlineCategorization({ authority: "human", cwd, wikiDir, agentId: "c" }, deps))).toBe(
        "conflict",
      );
      expect(getState(cwd).categoryError).toBe("wiki is busy");
    });

    it("409s outside summary — a live run owns its own pass", async () => {
      patchState(cwd, { phase: "batching", batch: [done] });
      const { deps, calls } = makeDeps();

      expect(errCode(await retryOutlineCategorization({ authority: "human", cwd, wikiDir, agentId: "c" }, deps))).toBe(
        "conflict",
      );
      expect(calls.runCategorization).toHaveLength(0);
    });
  });

  describe("editOutline", () => {
    beforeEach(() => {
      patchState(cwd, { phase: "review", draftPages: [draft("a", { title: "Old" })] });
    });

    it("renames, updates, adds, and deletes draft pages", async () => {
      expect(editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "rename", id: "a", title: "New" } }).ok).toBe(true);
      expect(getState(cwd).draftPages[0].title).toBe("New");

      editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "update", id: "a", purpose: "why", type: "flow" } });
      expect(getState(cwd).draftPages[0]).toMatchObject({ purpose: "why", type: "flow" });

      editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!,
        cwd,
        action: { op: "add", title: "Added", type: "module", topic: "t", purpose: "" },
      });
      expect(getState(cwd).draftPages.map((p) => p.title)).toContain("Added");

      editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "delete", id: "a" } });
      expect(getState(cwd).draftPages.find((p) => p.id === "a")).toBeUndefined();
    });

    it("404s editing a missing page and 409s outside review", async () => {
      expect(
        errCode(editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "rename", id: "ghost", title: "X" } })),
      ).toBe("not-found");

      patchState(cwd, { phase: "idle" });
      expect(errCode(editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "delete", id: "a" } }))).toBe("conflict");
    });
  });

  describe("cancelOutlineWithThroughput", () => {
    it("aborts an in-flight survey/outline into error", async () => {
      patchState(cwd, { phase: "surveying" });
      const r = await cancelOutlineWithThroughput({ cwd, wikiDir });
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("error");
      expect(getState(cwd).errorMessage).toBe("Cancelled");
    });

    it("discards the draft from review back to idle", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      await cancelOutlineWithThroughput({ cwd, wikiDir });
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).draftPages).toEqual([]);
    });

    it("fails queued/running pages and lands on summary from batching", async () => {
      patchState(cwd, {
        phase: "batching",
        batch: [
          { id: "a", title: "A", type: "module", topic: "t", status: "running", stdout: "", attempts: 1 },
          { id: "b", title: "B", type: "module", topic: "t", status: "done", stdout: "", attempts: 1, slug: "b" },
        ],
      });
      await cancelOutlineWithThroughput({ cwd, wikiDir });
      const s = getState(cwd);
      expect(s.phase).toBe("summary");
      expect(s.batch.find((p) => p.id === "a")!.status).toBe("failed");
      expect(s.batch.find((p) => p.id === "b")!.status).toBe("done"); // already-done untouched
    });

    it("clears a completed run back to idle", async () => {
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
      const r = await cancelOutlineWithThroughput({ cwd, wikiDir });
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).batch).toEqual([]);
      expect(getState(cwd).doneRedirectSlug).toBeUndefined();
    });

    it("clears an errored run back to idle", async () => {
      patchState(cwd, { phase: "error", errorMessage: "boom" });
      await cancelOutlineWithThroughput({ cwd, wikiDir });
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).errorMessage).toBeUndefined();
    });

    it("is a no-op when already idle", async () => {
      const r = await cancelOutlineWithThroughput({ cwd, wikiDir }); // fresh state = idle
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("idle");
    });
  });

  describe("the public snapshot", () => {
    it("returns the current state", async () => {
      patchState(cwd, { phase: "review" });
      expect(publicSnapshot(cwd).phase).toBe("review");
    });

    it("keeps the server-only preparedRun out of every op's snapshot", async () => {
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

      const edited = editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "rename", id: "a", title: "New" } });
      expect(edited.ok).toBe(true);
      if (!edited.ok) return;
      expect(Object.keys(edited.snapshot)).not.toContain("preparedRun");

      const approved = await approveOutlineWithBacklog(
        { reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a"] },
        makeDeps().deps,
      );
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(Object.keys(approved.snapshot)).not.toContain("preparedRun");
      expect(Object.keys(publicSnapshot(cwd))).not.toContain("preparedRun");
      // Redacted at the seam only — the server still holds it for Re-propose.
      expect(getState(cwd).preparedRun).toBe(preparedRun);
    });

    it("keeps the server-only runId out of every op's snapshot", async () => {
      // runId is the other server-only field. It is the reason the redaction
      // has to live in one place: `OutlineStateSnapshot` is an `Omit`, and a
      // value carrying an extra property is still assignable to an `Omit` type,
      // so a second hand-rolled redaction that stripped only `preparedRun`
      // would typecheck while leaking this. It did, until it was single-homed.
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });

      const edited = editOutline({ reviewRevision: publicSnapshot(cwd).reviewRevision!, cwd, action: { op: "rename", id: "a", title: "New" } });
      expect(edited.ok).toBe(true);
      if (!edited.ok) return;
      expect(Object.keys(edited.snapshot)).not.toContain("runId");

      const approved = await approveOutlineWithBacklog(
        { reviewRevision: publicSnapshot(cwd).reviewRevision!, authority: "human", cwd, wikiDir, agentId: "c", pageIds: ["a"] },
        makeDeps().deps,
      );
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(Object.keys(approved.snapshot)).not.toContain("runId");
      expect(Object.keys(publicSnapshot(cwd))).not.toContain("runId");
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
    /** A batch-scoped run carrying that frozen Coverage snapshot. */
    const batchScope = {
      kind: "batch" as const,
      coverage: scope,
      batch: { slicesAnalyzed: 1, areasAnalyzed: 1, gapsConsidered: 2, targetAreas: {} },
      partitionDrift: false,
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
      patchState(cwd, { phase: "summary", scope: batchScope });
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
      patchState(cwd, { phase: "summary" }); // no Coverage-launched scope
      const { deps } = makeDeps({ buildCoverage: async () => fresh });
      const r = await coveragePlanResult({ cwd, wikiDir }, deps);
      expect(errCode(r as PlanningResult)).toBe("bad-request");
    });

    it("500s when the live recompute throws", async () => {
      patchState(cwd, { phase: "summary", scope: batchScope });
      const { deps } = makeDeps({
        buildCoverage: async () => {
          throw new Error("walk failed");
        },
      });
      const r = await coveragePlanResult({ cwd, wikiDir }, deps);
      expect(errCode(r as PlanningResult)).toBe("internal");
    });
  });
});
