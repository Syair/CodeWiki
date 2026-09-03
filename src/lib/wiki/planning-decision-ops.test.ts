/**
 * The Planning-decision operation (ADR-0034). Hiding a proposal is a *durable*
 * personal decision, so the registry write has to land before the proposal
 * leaves review — otherwise a failed write silently loses the user's choice and
 * the proposal reappears on the next refresh with no trace of the click.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const registry = vi.hoisted(() => ({
  save: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  savePlanningDecision: registry.save,
  removePlanningDecision: registry.remove,
  clearPlanningDecisions: registry.clear,
}));

const {
  clearAllPlanningDecisions,
  hidePlanningProposal,
  restorePlanningDecision,
} = await import("./planning-decision-ops");
const { getState, patchState, resetState } = await import("./outline-state");
const { buildRoutingMap } = await import("./routing-map");
const { makePlanningDecision } = await import("./planning-decisions");

let cwd: string;

const draft = (id: string, title: string) => ({
  id,
  origin: "agent" as const,
  title,
  type: "flow" as const,
  purpose: `Purpose ${title}`,
  topic: `Document ${title}`,
  candidate_references: [{ kind: "file" as const, path: `src/${id}.ts` }],
});

const existingPage = (id: string) => ({
  id,
  slug: id.toLowerCase(),
  title: id,
  type: "module" as const,
  parent: null,
  provenance: "outline" as const,
  referencePaths: [`src/${id.toLowerCase()}.ts`],
});

/** A run parked in review with two proposals and one published Page. */
function inReview(pageIds: string[] = ["KEEPER"]) {
  patchState(cwd, {
    phase: "review",
    draftPages: [draft("p1", "First"), draft("p2", "Second")],
    preparedRun: {
      kind: "discovery",
      brief: { text: "", sections: [] } as never,
      map: buildRoutingMap(pageIds.map(existingPage)),
    },
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  registry.save.mockResolvedValue(undefined);
  registry.remove.mockResolvedValue(undefined);
  registry.clear.mockResolvedValue(undefined);
  cwd = await mkdtemp(join(tmpdir(), "planning-decision-ops-"));
  resetState(cwd);
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("hiding a proposal", () => {
  it("writes the decision before the proposal leaves review", async () => {
    inReview();
    const order: string[] = [];
    registry.save.mockImplementation(async () => {
      // At the moment of the write the proposal must still be in review.
      order.push(
        getState(cwd).draftPages.some((page) => page.id === "p1")
          ? "write-while-visible"
          : "write-after-hide",
      );
    });

    const result = await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });

    expect(result.ok).toBe(true);
    expect(order).toEqual(["write-while-visible"]);
    const state = getState(cwd);
    expect(state.draftPages.map((page) => page.id)).toEqual(["p2"]);
    expect(state.planningDecisions).toHaveLength(1);
  });

  it("leaves review untouched when the registry write fails", async () => {
    inReview();
    registry.save.mockRejectedValue(new Error("registry is read-only"));

    const result = await hidePlanningProposal({ cwd, pageId: "p1", reason: "not-useful" });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "internal", message: expect.stringContaining("registry is read-only") },
    });
    const state = getState(cwd);
    expect(state.draftPages.map((page) => page.id)).toEqual(["p1", "p2"]);
    expect(state.planningDecisions).toEqual([]);
    expect(state.hiddenDraftPages).toEqual({});
  });

  it("keeps both decisions when two hides interleave across the registry write", async () => {
    inReview();
    // Hold the first write open until the second has been issued, so the first
    // resumes against a state the second already changed.
    let releaseFirst: () => void = () => {};
    const firstIsWriting = new Promise<void>((resolve) => {
      registry.save.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((release) => {
          releaseFirst = release;
        });
      });
    });

    const first = hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });
    await firstIsWriting;
    const second = await hidePlanningProposal({ cwd, pageId: "p2", reason: "not-useful" });
    releaseFirst();

    expect((await first).ok).toBe(true);
    expect(second.ok).toBe(true);
    const state = getState(cwd);
    expect(state.draftPages).toEqual([]);
    expect(state.planningDecisions).toHaveLength(2);
    expect(Object.values(state.hiddenDraftPages).map((page) => page.id).sort()).toEqual([
      "p1",
      "p2",
    ]);
  });

  it("refuses a decision outside review", async () => {
    inReview();
    patchState(cwd, { phase: "batching" });

    const result = await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });

    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(registry.save).not.toHaveBeenCalled();
  });

  it("refuses an unknown proposal", async () => {
    inReview();

    const result = await hidePlanningProposal({ cwd, pageId: "nope", reason: "defer" });

    expect(result).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(registry.save).not.toHaveBeenCalled();
  });

  it("requires an already-covered decision to name a Page that still exists", async () => {
    inReview();

    const missingId = await hidePlanningProposal({ cwd, pageId: "p1", reason: "duplicate" });
    expect(missingId).toMatchObject({ ok: false, error: { code: "bad-request" } });

    const goneFromWiki = await hidePlanningProposal({
      cwd,
      pageId: "p1",
      reason: "duplicate",
      matchedPageId: "DELETED",
    });
    expect(goneFromWiki).toMatchObject({ ok: false, error: { code: "bad-request" } });

    const live = await hidePlanningProposal({
      cwd,
      pageId: "p1",
      reason: "duplicate",
      matchedPageId: "KEEPER",
    });
    expect(live.ok).toBe(true);
    expect(registry.save).toHaveBeenCalledTimes(1);
  });
});

describe("undoing a decision", () => {
  it("puts the hidden proposal back in review", async () => {
    inReview();
    await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });
    const [decision] = getState(cwd).planningDecisions;

    const result = await restorePlanningDecision({ cwd, key: decision.key });

    expect(result.ok).toBe(true);
    const state = getState(cwd);
    expect(state.draftPages.map((page) => page.id).sort()).toEqual(["p1", "p2"]);
    expect(state.planningDecisions).toEqual([]);
    expect(state.hiddenDraftPages).toEqual({});
  });

  it("keeps the proposal hidden when the registry delete fails", async () => {
    inReview();
    await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });
    const [decision] = getState(cwd).planningDecisions;
    registry.remove.mockRejectedValue(new Error("locked"));

    const result = await restorePlanningDecision({ cwd, key: decision.key });

    expect(result).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(getState(cwd).draftPages.map((page) => page.id)).toEqual(["p2"]);
  });

  it("restores every hidden proposal exactly once when decisions are cleared", async () => {
    inReview();
    await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });
    await hidePlanningProposal({ cwd, pageId: "p2", reason: "not-useful" });
    expect(getState(cwd).draftPages).toEqual([]);

    const result = await clearAllPlanningDecisions({ cwd });

    expect(result.ok).toBe(true);
    const state = getState(cwd);
    expect(state.draftPages.map((page) => page.id).sort()).toEqual(["p1", "p2"]);
    expect(state.planningDecisions).toEqual([]);
    expect(state.hiddenDraftPages).toEqual({});
  });

  it("keeps the decisions when the registry clear fails", async () => {
    inReview();
    await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });
    registry.clear.mockRejectedValue(new Error("locked"));

    const result = await clearAllPlanningDecisions({ cwd });

    expect(result).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(getState(cwd).planningDecisions).toHaveLength(1);
  });
});

describe("the snapshot a decision returns", () => {
  it("never carries the server-only prepared run to the client", async () => {
    inReview();

    const result = await hidePlanningProposal({ cwd, pageId: "p1", reason: "defer" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).not.toHaveProperty("preparedRun");
    expect(makePlanningDecision({ proposal: draft("p1", "First"), reason: "defer" }).key).toBe(
      getState(cwd).planningDecisions[0].key,
    );
  });
});
