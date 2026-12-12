import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { createFakeAgent } from "@/test/agents";
import { testFeature, testMap } from "@/test/feature-map";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartPage } from "@/test/state-chart-page";
import { describeFeaturePlan } from "./feature-plan";
import { clearOutlineStates, getState, publicSnapshot } from "./outline-state";
import { approveOutlineWithBacklog, planFeature, resolvePlanningIntent, type PlanningLifecycleDeps } from "./planning-ops";

describe("from a pending Feature to a Page", () => {
  let cwd: string, wikiDir: string;
  const feature = testFeature("Submit purchase", {
    files: ["src/pay.ts"], pages: [{ state: "pending", description: "Follow the checkout." }],
  });
  const { featureId } = feature;
  const pageId = newPageId();
  const source = (title: string) => stateChartPage("A useful explanation.")
    .replace("Sign-in", title).replace("---\n", `---\nid: ${pageId}\n`);
  const writeMap = (name = feature.name) => writeFile(
    featureMapPath(wikiDir), JSON.stringify(testMap([{ ...feature, name }])),
  );
  const open = async () => {
    const plan = await describeFeaturePlan(wikiDir, featureId);
    if (!plan) throw new Error("Expected a live Feature");
    return plan;
  };
  const review = async () => planFeature({ cwd, wikiDir, featureId, mode: "review", token: (await open()).token });

  beforeEach(async () => {
    cwd = await scratchDir("cw-plan-feature-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir);
  });
  afterEach(async () => {
    clearOutlineStates(cwd);
    await rm(cwd, { recursive: true, force: true });
  });

  it("requires the initial wiki and cannot create a placeholder by opening a link", async () => {
    expect(await describeFeaturePlan(wikiDir, featureId)).toBeNull();
    await writeMap();
    expect(await open()).toMatchObject({ pageCount: 0, name: feature.name });
    const initialFeature = { featureId, token: (await open()).token };
    expect(await resolvePlanningIntent({ cwd, wikiDir, initialFeature })).toMatchObject({
      ok: true, scope: { kind: "bootstrap", feature: { featureId } },
    });
    expect(await review()).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(getState(cwd).phase).toBe("idle");
    await writePage("other", source("Welcome"), { wikiDir });
    expect(await resolvePlanningIntent({ cwd, wikiDir, initialFeature })).toMatchObject({
      ok: false, result: { error: { code: "conflict" } },
    });
    expect(await review()).toMatchObject({ ok: true, snapshot: {
      phase: "review", draftPages: [{ title: feature.name, features: [featureId],
        purpose: expect.stringContaining(feature.userGoal),
        candidate_references: [{ path: "src/pay.ts" }] }], batch: [],
    } });
    expect(getState(cwd).preparedRun).toMatchObject({
      kind: "feature", brief: { features: { features: [{ id: featureId }] } },
    });
    expect((await review()).ok).toBe(false);
  });

  it("audit: a Category that cannot be reused does not suggest an impossible link", async () => {
    await writeMap();
    await writePage("category", ["---", "id: " + pageId, "title: " + feature.name, "type: overview",
      "role: category", "generated_at_sha: abc1234", "references: []", "---", "", "Choose a topic.", ""]
      .join("\n"), { wikiDir });
    const plan = await open();
    expect(plan.pageCount).toBe(1);
    expect(plan.candidates).toHaveLength(0);
    expect(plan.blocked ?? "").not.toMatch(/review it before linking/i);
    expect(plan.blocked).toMatch(/category.*different title/i);
    expect(plan.canRename).toBe(true);
    const rename = (title: string) => planFeature({ cwd, wikiDir, featureId, mode: "review", token: plan.token, title });
    expect((await rename(" Ｓubmit   purchase ")).ok).toBe(false);
    expect(await rename("Submit a purchase from the cart")).toMatchObject({
      ok: true, snapshot: { phase: "review", draftPages: [{ title: "Submit a purchase from the cart", features: [featureId] }] },
    });
    const draft = publicSnapshot(cwd);
    const agent = createFakeAgent({ respond: [] });
    const runBatch = vi.fn(async () => {});
    const approval = await approveOutlineWithBacklog({
      cwd, wikiDir, agentId: agent.id, pageIds: [draft.draftPages[0].id],
      authority: "human", reviewRevision: draft.reviewRevision!,
    }, { runBatch, resolveAgent: async () => ({ ok: true, agent }) } as unknown as PlanningLifecycleDeps);
    expect(approval.ok).toBe(true);
    expect(runBatch).toHaveBeenCalledTimes(1);
  });

  it("surfaces a similar title for review without blocking the new Page", async () => {
    await writeMap();
    await writePage("nearby", source("Submit purchase from the cart"), { wikiDir });
    const plan = await open();
    expect(plan.candidates[0]).toMatchObject({ exact: false, near: true });
    expect(plan.blocked).toBeNull();
    expect((await review()).ok).toBe(true);
  });

  it("offers reuse, rejects stale Page bytes and binds only after explicit confirmation", async () => {
    await writePage("checkout", source(feature.name), { wikiDir });
    expect(await describeFeaturePlan(wikiDir, featureId)).toBeNull();
    await writeMap();
    const initial = await open();
    expect(initial.candidates[0]).toMatchObject({ id: pageId, exact: true });
    expect((await review()).ok).toBe(false);
    const reuse = (token: string) => planFeature({ cwd, wikiDir, mode: "reuse", featureId, pageId, token });
    await writePage("checkout", source(feature.name) + "\nChanged.", { wikiDir, overwrite: true });
    expect((await reuse(initial.token)).ok).toBe(false);
    expect(await reuse((await open()).token)).toMatchObject({ ok: true });
    const result = await loadFeatureMap(wikiDir);
    expect(result).toMatchObject({ status: "ok", map: { features: [{ pages: [{ state: "linked", pageId }] }] } });
    expect(getState(cwd).phase).toBe("idle");
  });

  it("queues nothing if the map or duplicate candidates changed during Agent resolution", async () => {
    await writeMap();
    await writePage("welcome", source("Welcome"), { wikiDir });
    expect((await review()).ok).toBe(true);
    const before = publicSnapshot(cwd);
    const runBatch = vi.fn(async () => {});
    const agent = createFakeAgent({ respond: [] });
    const approve = (change: () => Promise<unknown>) => approveOutlineWithBacklog({
      cwd, wikiDir, agentId: agent.id, pageIds: [before.draftPages[0].id],
      authority: "human", reviewRevision: before.reviewRevision!,
    }, {
      runBatch,
      resolveAgent: async () => { await change(); return { ok: true, agent }; },
    } as unknown as PlanningLifecycleDeps);
    expect((await approve(() => writePage("welcome", source(feature.name), { wikiDir, overwrite: true }))).ok).toBe(false);
    expect((await approve(() => writeMap("Changed feature"))).ok).toBe(false);
    expect(runBatch).not.toHaveBeenCalled();
    expect(getState(cwd).batch).toEqual([]);
  });
});
