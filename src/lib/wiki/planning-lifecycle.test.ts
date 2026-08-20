import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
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
import type { StartBatchOptions } from "./outline-batch";
import type { CoverageGap, CoverageReport, CoverageGraph } from "./coverage";
import type { RoutingMap } from "./routing-map";
import {
  approveOutline,
  approveOutlineWithBacklog,
  cancelOutline,
  coveragePlanResult,
  editOutline,

  retryOutlinePage,

  type PlanningLifecycleDeps,
} from "./planning-lifecycle";
import { planningSnapshot, type PlanningResult } from "./planning-ops";
import {
  mutateProposalBacklog,
  persistMergedProposals,
  readProposalBacklog,
} from "./proposal-backlog";
import type { PlanningSlice } from "./planning-slices";
import { createCoverageCampaign, readCoverageCampaign } from "./coverage-campaign-store";
import {
  approveCampaignProposal,
  claimCampaignProposalGeneration,
  refreshCampaignProposalQueue,
} from "./coverage-campaign-proposals";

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

function makeDeps(over: Partial<PlanningLifecycleDeps> = {}) {
  const calls = {
    runBatch: [] as StartBatchOptions[],
    retryOnePage: [] as RetryArgs[],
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

  describe("approveOutline", () => {
    it("seeds the selected pages, moves to batching, fires the runner", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a"), draft("b")] });
      const { deps, calls } = makeDeps();

      const r = await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("batching");
      expect(getState(cwd).batch.map((p) => p.id)).toEqual(["a"]);
      expect(getState(cwd).batch[0].status).toBe("queued");
      expect(calls.runBatch).toHaveLength(1);
      // Records the resolved agent + model so the generation view can name it.
      expect(getState(cwd).runAgent).toEqual({
        id: "fake",
        model: null,
        effort: null,
      });
    });

    it("rejects approval when a campaign review run expires before the human gate", async () => {
      const campaign = await createCoverageCampaign(wikiDir, {
        id: "campaign-review-deadline",
        agentId: "codex",
        envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 1 },
        now: Date.now() - 1_000,
      });
      patchState(cwd, {
        phase: "review",
        draftPages: [draft("a")],
        runAgent: { id: "fake", model: null, effort: null, campaignId: campaign.id },
      });
      const { deps, calls } = makeDeps();

      const result = await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

      expect(errCode(result)).toBe("conflict");
      expect(getState(cwd).phase).toBe("review");
      expect(calls.runBatch).toHaveLength(0);
      await expect(readCoverageCampaign(wikiDir)).resolves.toMatchObject({
        status: "stopped",
        stopReason: "time-limit",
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

      const result = await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, deps);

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
      await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a", "b"] }, makeDeps().deps);
      expect(getState(cwd).batch.every((p) => p.parent === "area-1")).toBe(true);
    });

    it("leaves parent unset for an ordinary (non-Area) plan", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, makeDeps().deps);
      expect(getState(cwd).batch[0].parent).toBeUndefined();
    });

    it("400s when no selected id matches a draft page", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      const { deps, calls } = makeDeps();
      const r = await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["zzz"] }, deps);

      expect(errCode(r)).toBe("bad-request");
      expect(calls.runBatch).toHaveLength(0);
    });

    it("409s outside review", async () => {
      patchState(cwd, { phase: "idle", draftPages: [draft("a")] });
      expect(
        errCode(await approveOutline({ cwd, wikiDir, agentId: "c", pageIds: ["a"] }, makeDeps().deps)),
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

  describe("campaign generation evidence gate", () => {
    it("requeues stale reviewed semantics and sends only the fresh approval to runBatch", async () => {
      const planningSlice: PlanningSlice = {
        id: "community:src/a.ts", kind: "area", seedGaps: ["src/a.ts"], contextFiles: [],
        edges: [], areaIds: [], areaTitles: ["Unmapped"], nearbyPages: [],
        priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
      };
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
      const [staleDraft, freshDraft] = await persistMergedProposals({
        cwd,
        wikiDir,
        proposals: [
          {
            title: "Stale campaign proposal", type: "flow", purpose: "Initial stale purpose.",
            topic: "Stale topic.", candidate_references: [{ kind: "file", path: "src/a.ts" }],
            evidence: {
              sourceSliceIds: [planningSlice.id], targetFiles: ["src/a.ts"], nearbyPageIds: [],
              areaIds: [], handoffs: [], evidenceHash: "stale-evidence", noveltyMatches: [],
            },
          },
          {
            title: "Fresh campaign proposal", type: "flow", purpose: "Fresh purpose.",
            topic: "Fresh topic.", candidate_references: [{ kind: "file", path: "src/a.ts" }],
            evidence: {
              sourceSliceIds: [planningSlice.id], targetFiles: ["src/a.ts"], nearbyPageIds: [],
              areaIds: [], handoffs: [], evidenceHash: "fresh-evidence", noveltyMatches: [],
            },
          },
        ],
        scouts: [{
          sliceId: planningSlice.id, kind: "area", areaIds: [], areaTitles: ["Unmapped"],
          nearbyPages: [], evidenceHash: "slice-current", candidates: [], handoffs: [],
        }],
        slices: [planningSlice],
      });
      const campaign = await createCoverageCampaign(wikiDir, {
        id: "campaign-generation-gate",
        agentId: "codex",
        envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 120_000 },
      });
      const graph = coverageGraph([gap("src/a.ts", 1)]);
      const sourceHash = createHash("sha256").update("export const a = 1;", "utf8").digest("hex");
      const queueDeps = {
        buildCoverageGraph: async () => graph,
        loadDecisions: async () => [],
        saveDecision: async () => undefined,
        hashSourceFiles: async () => ({ "src/a.ts": sourceHash }),
        hashSlice: async () => "slice-current",
      };
      const initialQueue = await refreshCampaignProposalQueue(
        { cwd, wikiDir, campaignId: campaign.id },
        queueDeps,
      );
      for (const item of initialQueue.items) {
        await approveCampaignProposal(
          { cwd, wikiDir, campaignId: campaign.id, proposalId: item.id, reviewHash: item.reviewHash },
          queueDeps,
        );
      }
      await mutateProposalBacklog(wikiDir, async (entries) => {
        const entry = entries.find((candidate) => candidate.id === staleDraft.id);
        if (entry) entry.purpose = "Changed after human approval.";
        return { entries, result: entries };
      });
      patchState(cwd, {
        phase: "review",
        draftPages: [staleDraft, freshDraft],
        preparedRun: {
          kind: "batch", slices: [planningSlice], pageBudget: 8,
          brief: { pages: [], totalPages: 0, includedPages: 0, truncated: false, text: "{}" },
          map: emptyMap,
        },
      });
      const { deps, calls } = makeDeps({
        buildCoverageGraph: async () => graph,
        claimCampaignGeneration: (input) => claimCampaignProposalGeneration(input, queueDeps),
      });

      const result = await approveOutlineWithBacklog(
        {
          cwd,
          wikiDir,
          agentId: "c",
          campaignId: campaign.id,
          pageIds: [staleDraft.id, freshDraft.id],
        },
        deps,
      );


      expect(result.ok).toBe(true);
      expect(calls.runBatch).toHaveLength(1);
      expect(getState(cwd).batch.map((page) => page.id)).toEqual([freshDraft.id]);
      const entries = await readProposalBacklog(wikiDir);
      expect(entries.find((entry) => entry.id === staleDraft.id)?.status).toBe("ready");
      expect(entries.find((entry) => entry.id === freshDraft.id)?.status).toBe("generating");
      expect((await readCoverageCampaign(wikiDir))?.staleRequeued).toBe(1);
    });

    it("does not reach runBatch when the locked generation CAS observes a raced edit", async () => {
      const planningSlice: PlanningSlice = {
        id: "community:src/a.ts", kind: "area", seedGaps: ["src/a.ts"], contextFiles: [],
        edges: [], areaIds: [], areaTitles: ["Unmapped"], nearbyPages: [],
        priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
      };
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/a.ts"), "export const a = 1;", "utf8");
      const [page] = await persistMergedProposals({
        cwd, wikiDir,
        proposals: [{
          title: "Raced campaign proposal", type: "flow", purpose: "Reviewed purpose.",
          topic: "Reviewed topic.", candidate_references: [{ kind: "file", path: "src/a.ts" }],
          evidence: {
            sourceSliceIds: [planningSlice.id], targetFiles: ["src/a.ts"], nearbyPageIds: [],
            areaIds: [], handoffs: [], evidenceHash: "raced-evidence", noveltyMatches: [],
          },
        }],
        scouts: [{
          sliceId: planningSlice.id, kind: "area", areaIds: [], areaTitles: ["Unmapped"],
          nearbyPages: [], evidenceHash: "slice-current", candidates: [], handoffs: [],
        }],
        slices: [planningSlice],
      });
      const campaign = await createCoverageCampaign(wikiDir, {
        id: "campaign-generation-race",
        agentId: "codex",
        envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 120_000 },
      });
      const graph = coverageGraph([gap("src/a.ts", 1)]);
      const sourceHash = createHash("sha256").update("export const a = 1;", "utf8").digest("hex");
      const queueDeps = {
        buildCoverageGraph: async () => graph,
        loadDecisions: async () => [],
        saveDecision: async () => undefined,
        hashSourceFiles: async () => ({ "src/a.ts": sourceHash }),
        hashSlice: async () => "slice-current",
      };
      const queue = await refreshCampaignProposalQueue(
        { cwd, wikiDir, campaignId: campaign.id },
        queueDeps,
      );
      await approveCampaignProposal(
        { cwd, wikiDir, campaignId: campaign.id, proposalId: page.id, reviewHash: queue.items[0].reviewHash },
        queueDeps,
      );
      patchState(cwd, {
        phase: "review",
        draftPages: [page],
        preparedRun: {
          kind: "batch", slices: [planningSlice], pageBudget: 8,
          brief: { pages: [], totalPages: 0, includedPages: 0, truncated: false, text: "{}" },
          map: emptyMap,
        },
      });
      const { deps, calls } = makeDeps({
        buildCoverageGraph: async () => graph,
        claimCampaignGeneration: (input) => claimCampaignProposalGeneration(input, {
          ...queueDeps,
          beforeGenerationClaim: async () => {
            await mutateProposalBacklog(wikiDir, async (entries) => {
              const entry = entries.find((candidate) => candidate.id === page.id);
              if (entry) entry.topic = "Raced after the queue snapshot.";
              return { entries, result: entries };
            });
          },
        }),
      });

      const result = await approveOutlineWithBacklog(
        { cwd, wikiDir, agentId: "c", campaignId: campaign.id, pageIds: [page.id] },
        deps,
      );

      expect(errCode(result)).toBe("conflict");
      expect(calls.runBatch).toHaveLength(0);
      expect((await readProposalBacklog(wikiDir)).find((entry) => entry.id === page.id)?.status).toBe("ready");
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

      const r = await retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      expect(calls.retryOnePage[0]).toMatchObject({ pageId: "p" });
    });

    it("leaves the live batch controller alone when retrying mid-batch", async () => {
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

      const r = await retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, deps);

      expect(r.ok).toBe(true);
      expect(calls.retryOnePage[0]).toMatchObject({ pageId: "p" });
      expect(controller.signal.aborted).toBe(false);
      expect(getAbortController(cwd)).toBe(controller);
    });

    it("mints a fresh controller when the previous run was cancelled", async () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      const cancelled = newAbortController(cwd);
      cancelled.abort();

      await retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps);

      // Otherwise the retry would inherit an already-aborted signal and die on
      // its first agent call.
      expect(getAbortController(cwd)).not.toBe(cancelled);
      expect(getAbortController(cwd)?.signal.aborted).toBe(false);
    });

    it("404s an unknown page and 409s a non-failed page or wrong phase", async () => {
      patchState(cwd, { phase: "summary", batch: [failed] });
      expect(
        errCode(await retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "ghost" }, makeDeps().deps)),
      ).toBe("not-found");

      patchState(cwd, { phase: "summary", batch: [{ ...failed, status: "done" }] });
      expect(
        errCode(await retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps)),
      ).toBe("conflict");

      patchState(cwd, { phase: "review", batch: [failed] });
      expect(
        errCode(await retryOutlinePage({ cwd, wikiDir, agentId: "c", pageId: "p" }, makeDeps().deps)),
      ).toBe("conflict");
    });
  });

  describe("editOutline", () => {
    beforeEach(() => {
      patchState(cwd, { phase: "review", draftPages: [draft("a", { title: "Old" })] });
    });

    it("renames, updates, adds, and deletes draft pages", async () => {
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

    it("404s editing a missing page and 409s outside review", async () => {
      expect(
        errCode(editOutline({ cwd, action: { op: "rename", id: "ghost", title: "X" } })),
      ).toBe("not-found");

      patchState(cwd, { phase: "idle" });
      expect(errCode(editOutline({ cwd, action: { op: "delete", id: "a" } }))).toBe("conflict");
    });
  });

  describe("cancelOutline", () => {
    it("aborts an in-flight survey/outline into error", async () => {
      patchState(cwd, { phase: "surveying" });
      const r = cancelOutline({ cwd });
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("error");
      expect(getState(cwd).errorMessage).toBe("Cancelled");
    });

    it("discards the draft from review back to idle", async () => {
      patchState(cwd, { phase: "review", draftPages: [draft("a")] });
      cancelOutline({ cwd });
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
      cancelOutline({ cwd });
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
      const r = cancelOutline({ cwd });
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).batch).toEqual([]);
      expect(getState(cwd).doneRedirectSlug).toBeUndefined();
    });

    it("clears an errored run back to idle", async () => {
      patchState(cwd, { phase: "error", errorMessage: "boom" });
      cancelOutline({ cwd });
      expect(getState(cwd).phase).toBe("idle");
      expect(getState(cwd).errorMessage).toBeUndefined();
    });

    it("is a no-op when already idle", async () => {
      const r = cancelOutline({ cwd }); // fresh state = idle
      expect(r.ok).toBe(true);
      expect(getState(cwd).phase).toBe("idle");
    });
  });

  describe("the public snapshot", () => {
    it("returns the current state", async () => {
      patchState(cwd, { phase: "review" });
      expect(planningSnapshot(cwd).phase).toBe("review");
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

      const edited = editOutline({ cwd, action: { op: "rename", id: "a", title: "New" } });
      expect(edited.ok).toBe(true);
      if (!edited.ok) return;
      expect(Object.keys(edited.snapshot)).not.toContain("preparedRun");

      const approved = await approveOutline(
        { cwd, wikiDir, agentId: "c", pageIds: ["a"] },
        makeDeps().deps,
      );
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(Object.keys(approved.snapshot)).not.toContain("preparedRun");
      expect(Object.keys(planningSnapshot(cwd))).not.toContain("preparedRun");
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

      const edited = editOutline({ cwd, action: { op: "rename", id: "a", title: "New" } });
      expect(edited.ok).toBe(true);
      if (!edited.ok) return;
      expect(Object.keys(edited.snapshot)).not.toContain("runId");

      const approved = await approveOutline(
        { cwd, wikiDir, agentId: "c", pageIds: ["a"] },
        makeDeps().deps,
      );
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(Object.keys(approved.snapshot)).not.toContain("runId");
      expect(Object.keys(planningSnapshot(cwd))).not.toContain("runId");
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
      expect(errCode(r as PlanningResult)).toBe("bad-request");
    });

    it("500s when the live recompute throws", async () => {
      patchState(cwd, { phase: "summary", coverageScope: scope });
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
