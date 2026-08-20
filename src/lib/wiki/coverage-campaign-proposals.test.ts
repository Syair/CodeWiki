import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoverageGraph } from "./coverage";
import { buildRoutingMap } from "./routing-map";
import type { PlanningSlice } from "./planning-slices";
import type { EvidenceProposedPage } from "./merge-run";
import {
  mutateProposalBacklog,
  persistMergedProposals,
  readProposalBacklog,
} from "./proposal-backlog";
import {
  approveCampaignProposal,
  claimCampaignProposalGeneration,
  declineCampaignProposal,
  refreshCampaignProposalQueue,
  requeueCampaignEntriesOnStop,
} from "./coverage-campaign-proposals";
import {
  createCoverageCampaign,
  incrementCoverageCampaignStaleRequeued,
  readCoverageCampaign,
  stopCoverageCampaign,
} from "./coverage-campaign-store";

let cwd: string;
let wikiDir: string;
let sourceVersion = "one";
const slice: PlanningSlice = {
  id: "frontier:test",
  kind: "area",
  seedGaps: ["src/a.ts"],
  contextFiles: [],
  edges: [],
  areaIds: [],
  areaTitles: [],
  nearbyPages: [],
  priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
};

const graph = (): CoverageGraph => ({
  report: {
    totals: { files: 1, documented: 0, mapped: 0, unmapped: 1 },
    areas: [],
    files: [],
    gaps: [{ path: "src/a.ts", tier: "unmapped", degree: 1, area: null }],
  },
  edges: [],
  map: buildRoutingMap([]),
});

const proposal = (title: string): EvidenceProposedPage => ({
  title,
  type: "flow",
  purpose: `Purpose ${title}`,
  topic: `Topic ${title}`,
  candidate_references: [{ kind: "file", path: "src/a.ts" }],
  evidence: {
    sourceSliceIds: [slice.id],
    targetFiles: ["src/a.ts"],
    nearbyPageIds: [],
    areaIds: [],
    handoffs: [],
    evidenceHash: `evidence-${title}`,
    noveltyMatches: [],
  },
});

const decisions = {
  loadDecisions: async () => [],
  saveDecision: vi.fn(async () => undefined),
};

function deps() {
  return {
    buildCoverageGraph: async () => graph(),
    loadDecisions: decisions.loadDecisions,
    saveDecision: decisions.saveDecision,
    hashSourceFiles: async () => ({ "src/a.ts": sourceVersion }),
    hashSlice: async () => "slice-current",
  };
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "coverage-campaign-proposals-"));
  wikiDir = join(cwd, ".codewiki");
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src/a.ts"), sourceVersion, "utf8");
  await createCoverageCampaign(wikiDir, {
    id: "campaign-queue",
    agentId: "codex",
    envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 120_000 },
  });
  await persistMergedProposals({
    cwd,
    wikiDir,
    proposals: [proposal("Queue item")],
    scouts: [{
      sliceId: slice.id,
      kind: "area",
      areaIds: [],
      areaTitles: [],
      nearbyPages: [],
      evidenceHash: "slice-old",
      candidates: [],
      handoffs: [],
    }],
    slices: [slice],
  });
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
  sourceVersion = "one";
  vi.clearAllMocks();
});

describe("campaign proposal queue", () => {
  it("publishes a review hash, rejects stale CAS, and requeues approved evidence", async () => {
    const injected = deps();
    const first = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    const item = first.items[0];
    expect(item.status).toBe("ready");
    expect(item.reviewHash).toMatch(/^[0-9a-f]{64}$/);

    await approveCampaignProposal(
      { cwd, wikiDir, campaignId: "campaign-queue", proposalId: item.id, reviewHash: item.reviewHash },
      injected,
    );
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("approved");

    sourceVersion = "changed";
    const refreshed = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    expect(refreshed.staleRequeued).toBe(1);
    expect(refreshed.demotedApprovals).toBe(1);
    expect(refreshed.counts.ready).toBe(1);
    expect(refreshed.items[0].reviewHash).not.toBe(item.reviewHash);
    await incrementCoverageCampaignStaleRequeued(wikiDir, refreshed.staleRequeued, Date.now(), "campaign-queue");
    expect((await readCoverageCampaign(wikiDir))?.staleRequeued).toBe(1);

    await approveCampaignProposal(
      {
        cwd,
        wikiDir,
        campaignId: "campaign-queue",
        proposalId: item.id,
        reviewHash: refreshed.items[0].reviewHash,
      },
      injected,
    );
    const preserved = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    expect(preserved.counts.approved).toBe(1);
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("approved");

    await expect(
      approveCampaignProposal(
        { cwd, wikiDir, campaignId: "campaign-queue", proposalId: item.id, reviewHash: item.reviewHash },
        injected,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("changes the review hash when full proposal semantics change", async () => {
    const injected = deps();
    const first = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    await mutateProposalBacklog(wikiDir, async (entries) => {
      const entry = entries[0];
      if (entry) {
        entry.purpose = "Changed purpose";
        entry.topic = "Changed topic";
        entry.candidate_references = [{ kind: "symbol", path: "src/a.ts", symbol: "changed" }];
        entry.area_files = ["src/a.ts", "src/extra.ts"];
        entry.evidence = {
          ...entry.evidence!,
          nearbyPageIds: ["nearby"],
          noveltyMatches: [{ pageId: "nearby", title: "Nearby", score: 0.5, reason: "title" }],
        };
      }
      return { entries, result: entries };
    });
    const changed = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    expect(changed.items[0].reviewHash).not.toBe(first.items[0].reviewHash);
    expect(changed.items[0].purpose).toBe("Changed purpose");
    expect(changed.items[0].topic).toBe("Changed topic");
    expect(changed.items[0].candidateReferences[0]).toMatchObject({ symbol: "changed" });
    expect(changed.items[0].evidence.nearbyPageIds).toEqual(["nearby"]);
  });

  it("rechecks semantic content inside the generation CAS and never claims a raced edit", async () => {
    const initial = deps();
    const queue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      initial,
    );
    const item = queue.items[0];
    await approveCampaignProposal(
      { cwd, wikiDir, campaignId: "campaign-queue", proposalId: item.id, reviewHash: item.reviewHash },
      initial,
    );
    const racing = {
      ...initial,
      beforeGenerationClaim: async () => {
        await mutateProposalBacklog(wikiDir, async (entries) => {
          const entry = entries.find((candidate) => candidate.id === item.id);
          if (entry) entry.purpose = "Changed after review, before generation";
          return { entries, result: entries };
        });
      },
    };

    await expect(
      claimCampaignProposalGeneration(
        { cwd, wikiDir, campaignId: "campaign-queue", proposalIds: [item.id] },
        racing,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    const entry = (await readProposalBacklog(wikiDir)).find((candidate) => candidate.id === item.id);
    expect(entry?.status).toBe("ready");
    expect(entry?.reviewHash).not.toBe(item.reviewHash);
  });

  it("rejects missing and ready entries at the generation boundary", async () => {
    const injected = deps();
    const queue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    await expect(
      claimCampaignProposalGeneration(
        { cwd, wikiDir, campaignId: "campaign-queue", proposalIds: [queue.items[0].id] },
        injected,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      claimCampaignProposalGeneration(
        { cwd, wikiDir, campaignId: "campaign-queue", proposalIds: ["missing-proposal"] },
        injected,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("claims only fresh approvals while requeueing a stale sibling", async () => {
    const injected = deps();
    await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [proposal("Fresh sibling")],
      scouts: [{
        sliceId: slice.id,
        kind: "area",
        areaIds: [],
        areaTitles: [],
        nearbyPages: [],
        evidenceHash: "slice-old",
        candidates: [],
        handoffs: [],
      }],
      slices: [slice],
    });
    const queue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    const stale = queue.items.find((entry) => entry.title === "Queue item");
    const fresh = queue.items.find((entry) => entry.title === "Fresh sibling");
    expect(stale).toBeDefined();
    expect(fresh).toBeDefined();
    if (!stale || !fresh) return;
    await approveCampaignProposal(
      { cwd, wikiDir, campaignId: "campaign-queue", proposalId: stale.id, reviewHash: stale.reviewHash },
      injected,
    );
    await approveCampaignProposal(
      { cwd, wikiDir, campaignId: "campaign-queue", proposalId: fresh.id, reviewHash: fresh.reviewHash },
      injected,
    );
    await mutateProposalBacklog(wikiDir, async (entries) => {
      const entry = entries.find((candidate) => candidate.id === stale.id);
      if (entry) entry.topic = "Stale topic";
      return { entries, result: entries };
    });
    const claim = await claimCampaignProposalGeneration(
      { cwd, wikiDir, campaignId: "campaign-queue", proposalIds: [stale.id, fresh.id] },
      injected,
    );
    expect(claim.claimedIds).toEqual([fresh.id]);
    expect(claim.staleIds).toEqual([stale.id]);
    const entries = await readProposalBacklog(wikiDir);
    expect(entries.find((entry) => entry.id === stale.id)?.status).toBe("ready");
    expect(entries.find((entry) => entry.id === fresh.id)?.status).toBe("generating");
  });
  it("rejects approval when Stop wins during the live evidence read", async () => {
    const initial = deps();
    const queue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      initial,
    );
    const item = queue.items[0];
    const racing = {
      ...initial,
      hashSourceFiles: async () => {
        await stopCoverageCampaign(wikiDir, "cancelled");
        return { "src/a.ts": sourceVersion };
      },
    };

    await expect(
      approveCampaignProposal(
        { cwd, wikiDir, campaignId: "campaign-queue", proposalId: item.id, reviewHash: item.reviewHash },
        racing,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("ready");
    expect((await readCoverageCampaign(wikiDir))?.status).toBe("stopped");
  });

  it("supports not-useful and duplicate decisions with the existing decision model", async () => {
    const notUsefulDeps = deps();
    const notUsefulQueue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      notUsefulDeps,
    );
    await declineCampaignProposal(
      {
        cwd,
        wikiDir,
        campaignId: "campaign-queue",
        proposalId: notUsefulQueue.items[0].id,
        reviewHash: notUsefulQueue.items[0].reviewHash,
        reason: "not-useful",
      },
      notUsefulDeps,
    );
    expect(decisions.saveDecision).toHaveBeenCalledWith(cwd, expect.objectContaining({ reason: "not-useful" }));
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("not-useful");

    await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [proposal("Duplicate item")],
      scouts: [{
        sliceId: slice.id,
        kind: "area",
        areaIds: [],
        areaTitles: [],
        nearbyPages: [],
        evidenceHash: "slice-old",
        candidates: [],
        handoffs: [],
      }],
      slices: [slice],
    });
    const duplicateMap = buildRoutingMap([{
      id: "existing-page",
      slug: "existing-page",
      title: "Existing Page",
      type: "flow",
      parent: null,
      provenance: "outline",
      referencePaths: ["src/a.ts"],
    }]);
    const duplicateDeps = {
      ...deps(),
      buildCoverageGraph: async () => ({ ...graph(), map: duplicateMap }),
    };
    const duplicateQueue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      duplicateDeps,
    );
    const duplicate = duplicateQueue.items.find((entry) => entry.title === "Duplicate item");
    expect(duplicate).toBeDefined();
    if (!duplicate) return;
    await declineCampaignProposal(
      {
        cwd,
        wikiDir,
        campaignId: "campaign-queue",
        proposalId: duplicate.id,
        reviewHash: duplicate.reviewHash,
        reason: "duplicate",
        matchedPageId: "existing-page",
      },
      duplicateDeps,
    );
    expect(decisions.saveDecision).toHaveBeenCalledWith(cwd, expect.objectContaining({
      reason: "duplicate",
      matchedPageId: "existing-page",
    }));
    expect((await readProposalBacklog(wikiDir)).find((entry) => entry.id === duplicate.id)?.status).toBe("covered");
  });
  it("declines through the existing decision reasons and atomically requeues on stop", async () => {
    const injected = deps();
    const queue = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    const item = queue.items[0];
    await approveCampaignProposal(
      { cwd, wikiDir, campaignId: "campaign-queue", proposalId: item.id, reviewHash: item.reviewHash },
      injected,
    );
    await requeueCampaignEntriesOnStop(wikiDir);
    const ready = await refreshCampaignProposalQueue(
      { cwd, wikiDir, campaignId: "campaign-queue" },
      injected,
    );
    await declineCampaignProposal(
      {
        cwd,
        wikiDir,
        campaignId: "campaign-queue",
        proposalId: item.id,
        reviewHash: ready.items[0].reviewHash,
        reason: "defer",
      },
      injected,
    );
    expect(decisions.saveDecision).toHaveBeenCalledWith(cwd, expect.objectContaining({ reason: "defer" }));
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("deferred");
  });
});