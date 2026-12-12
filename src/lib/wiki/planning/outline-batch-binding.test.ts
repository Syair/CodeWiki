/**
 * Binding after publication, through the batch and the single-Page retry
 * (COD-238). The Feature map, the Pages and the binding are real; only the
 * Agent work is faked.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GenerateExecutionResult, GenerateOptions, GenerateResult } from "@/lib/wiki/generation/generate-page";
import { loadFeatureMap, readFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { pageRevision, retryBinding } from "@/lib/wiki/map-integrator/binding";
import { readFailedBindings } from "@/lib/wiki/map-integrator/binding-store";
import { draftOfMap, type DraftFeature } from "@/lib/wiki/map-integrator/draft";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";
import { newPageId } from "@/lib/wiki/page/id";
import type { CategorizationResult } from "@/lib/wiki/categories/categorize-run";
import { featureMapPath, pagePath } from "@/lib/wiki/store/layout";
import { createFakeAgent } from "@/test/agents";
import { writePage } from "@/test/page-file";
import { preparedCreate } from "@/test/prepared-page";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { retryOnePage, runBatch, type GenerateFn } from "./outline-batch";
import { describeFeaturePlan } from "./feature-plan";
import { approveOutlineWithBacklog, planFeature, type PlanningLifecycleDeps } from "./planning-ops";
import {
  clearOutlineStates,
  getState,
  newAbortController,
  patchState,
  resetState,
  type BatchPageState,
} from "./outline-state";

const NOW = new Date("2026-11-18T09:30:00.000Z");

function feature(key: string, overrides: Partial<DraftFeature> = {}): DraftFeature {
  return {
    ref: { kind: "new", key },
    name: `Feature ${key}`,
    userGoal: `Goal of ${key}.`,
    actor: "A maintainer",
    expectedOutcome: `Outcome of ${key}.`,
    boundary: `Boundary of ${key}.`,
    nonGoals: [],
    domain: null,
    evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }],
    pages: [{ state: "pending", description: `A Page that explains ${key}.` }],
    stateCharts: { applicability: "undetermined", reason: "Not examined." },
    handsOverTo: [],
    verify: false,
    replaces: [],
    ...overrides,
  };
}

const skippedCategories = async (): Promise<CategorizationResult> => ({
  ok: true,
  stamped: [],
  rebalance: { ok: true, status: "skipped-small", pageCount: 0 },
});

describe("binding a batch's Pages to their Features", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let signIn: Feature;
  let search: Feature;
  // Counts every Agent call of a test: a binding, and its retry, make none.
  const agent = createFakeAgent({ respond: "" });

  const mapText = () => readFile(featureMapPath(wikiDir), "utf8");
  const featureNow = async (id: string) => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(`map is ${load.status}`);
    return load.map.features.find((entry) => entry.featureId === id)!;
  };
  const row = (id: string) => getState(root).batch.find((page) => page.id === id)!;

  function queued(id: string, features: string[]): BatchPageState {
    return { id, title: id, type: "module", topic: `topic ${id}`, features, status: "queued", stdout: "", attempts: 0 };
  }

  function seedBatch(pages: BatchPageState[]): void {
    resetState(root);
    patchState(root, { phase: "batching", batch: pages });
    newAbortController(root);
  }

  /** A deferred generation of a fresh Page, accepted by Publication, that reports what it wrote. */
  function deferred(
    title: string,
    landed?: (path: string) => Promise<void>,
  ): Extract<GenerateExecutionResult, { publication: unknown }> {
    return {
      ok: true,
      attempts: 1,
      publication: async () => {
        const id = newPageId();
        const page = await preparedCreate({ cwd: root, wikiDir, title, id });
        return {
          page,
          landed: async (written) => {
            await landed?.(written.path);
            return {
              ok: true as const,
              slug: written.slug,
              path: written.path,
              url: `/wiki/${written.slug}`,
              attempts: 1,
              id,
              revision: pageRevision(page.source),
            };
          },
        };
      },
    };
  }

  const batch = (generate: GenerateFn) =>
    runBatch({
      authority: "human",
      projectPath: root,
      agent,
      cwd: root,
      wikiDir,
      generate,
      groupedGeneration: false,
      categorize: skippedCategories,
    });

  /** Change the map the way another writer would, while a run is under way. */
  async function moveMap(): Promise<void> {
    const read = await readFeatureMap(wikiDir);
    if (read.load.status !== "ok" || read.revision === null) throw new Error("no map");
    const moved = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: read.revision,
      draft: { ...draftOfMap(read.load.map), unknowns: ["Whether there is a CLI."] },
      git: git.git,
      now: () => NOW,
    });
    if (!moved.ok) throw new Error(moved.message);
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-batch-binding-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "auth.ts"), "export function login() { return 1; }\n", "utf8");
    git = stampingGit({ cwd: root, files: ["src/auth.ts"], dirtyFiles: [] });
    const seeded = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      draft: {
        appScope: "A small app.",
        checkedScope: [],
        unknowns: [],
        featureDomains: [],
        features: [
          feature("sign-in", {
            stateCharts: {
              applicability: "applicable",
              reason: "Signing in has visible steps.",
              links: [{ state: "pending", description: "Sign in" }],
            },
          }),
          feature("search"),
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
      git: git.git,
      now: () => NOW,
    });
    if (!seeded.ok) throw new Error(seeded.message);
    [signIn, search] = seeded.map.features;
    agent.calls.length = 0;
  });

  afterEach(async () => {
    clearOutlineStates(root);
    await rm(root, { recursive: true, force: true });
  });

  it.each([false, true])("publishes only the reviewed Feature and retries just its binding (map changed %s)", async moved => {
    const welcome = await preparedCreate({ cwd: root, wikiDir, title: "Welcome", id: newPageId() });
    await writePage("welcome", welcome.source, { wikiDir });
    const { featureId } = signIn;
    const plan = await describeFeaturePlan(wikiDir, featureId);
    const reviewed = await planFeature({ cwd: root, wikiDir, featureId, token: plan!.token, mode: "review" });
    if (!reviewed.ok) throw new Error(reviewed.error.message);
    const id = reviewed.snapshot.draftPages[0].id;
    let writing: Promise<void> | undefined;
    let writes = 0;
    const approved = await approveOutlineWithBacklog({
      cwd: root, wikiDir, authority: "human", pageIds: [id], agentId: agent.id,
      reviewRevision: reviewed.snapshot.reviewRevision!,
    }, {
      resolveAgent: async () => ({ ok: true, agent }),
      runBatch: () => {
        writing = (async () => {
          if (moved) await moveMap();
          await batch(async (opts: GenerateOptions) => {
            writes++;
            expect(JSON.parse(opts.planningBrief!).features[0].id).toBe(featureId);
            expect(opts.candidateReferences).toEqual(signIn.evidence.map(e => e.reference));
            expect(opts.stateChartRequests).toEqual([{ chartId: "sign-in", task: "Sign in" }]);
            return deferred("Signing in");
          });
        })();
        return writing;
      },
    } as unknown as PlanningLifecycleDeps);
    expect(approved.ok).toBe(true);
    await writing;
    expect(row(id).status).toBe("done");
    if (moved) {
      expect(row(id).binding?.state).toBe("failed");
      const [failed] = await readFailedBindings(wikiDir);
      const outcome = await retryBinding({ cwd: root, wikiDir, authority: "human", failed, git: git.git });
      expect(outcome.state).toBe("bound");
    } else {
      expect(row(id).binding?.state).toBe("bound");
    }
    expect((await featureNow(featureId)).pages).toEqual([{ state: "linked", pageId: row(id).pageId }]);
    expect(writes).toBe(1);
    expect(agent.calls).toHaveLength(0);
  });

  it("binds the Pages the batch kept, once it is published and reconciled", async () => {
    seedBatch([queued("a", [signIn.featureId]), queued("b", [search.featureId]), queued("c", [])]);
    const titles: Record<string, string> = { "topic a": "Signing in", "topic b": "Searching", "topic c": "Other" };

    await batch(async (opts: GenerateOptions) => deferred(titles[opts.topic]));

    expect(getState(root).batch.map((page) => page.status)).toEqual(["done", "done", "done"]);
    expect((await featureNow(signIn.featureId)).pages).toEqual([{ state: "linked", pageId: row("a").pageId }]);
    expect((await featureNow(search.featureId)).pages).toEqual([{ state: "linked", pageId: row("b").pageId }]);
    expect(row("a").binding).toEqual({ state: "bound" });
    expect(row("b").binding).toEqual({ state: "bound" });
    // A row written for no Feature has nothing to bind.
    expect(row("c").binding).toBeUndefined();
    // The run now expects the map it wrote, so a retry of one Page can still bind.
    expect(getState(root).featureBinding?.mapRevision).toBe((await readFeatureMap(wikiDir)).revision);
    expect(await readFailedBindings(wikiDir)).toEqual([]);
  });

  it("asks the first Page written for a Feature for the State chart the Feature waits for", async () => {
    seedBatch([queued("a", [signIn.featureId]), queued("b", [signIn.featureId, search.featureId])]);
    const asked: Record<string, unknown> = {};

    await batch(async (opts: GenerateOptions) => {
      asked[opts.topic] = opts.stateChartRequests;
      return deferred(opts.topic === "topic a" ? "Signing in" : "Searching");
    });

    expect(asked["topic a"]).toEqual([{ chartId: "sign-in", task: "Sign in" }]);
    expect(asked["topic b"]).toBeUndefined();
  });

  it("leaves no link to a Page the batch rolled back", async () => {
    const before = await mapText();
    seedBatch([queued("a", [signIn.featureId])]);

    // The Page lands and is then mangled, so CrossLink reconciliation fails
    // and the batch deletes its new Pages.
    await batch(async () => deferred("Signing in", (path) => writeFile(path, "not a valid CodeWiki page", "utf8")));

    expect(row("a").status).toBe("failed");
    await expect(readFile(pagePath(wikiDir, "signing-in"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await mapText()).toBe(before);
    expect(row("a").binding).toBeUndefined();
    expect(await readFailedBindings(wikiDir)).toEqual([]);
  });

  it("keeps the Pages and the pending links when the map changed during the batch", async () => {
    seedBatch([queued("a", [signIn.featureId])]);

    await batch(async () => {
      await moveMap();
      return deferred("Signing in");
    });

    // The publication held, and stays: a refused binding removes nothing.
    expect(row("a").status).toBe("done");
    await expect(readFile(pagePath(wikiDir, row("a").slug!), "utf8")).resolves.toContain("Signing in");
    expect((await featureNow(signIn.featureId)).pages).toEqual(signIn.pages);
    expect(row("a").binding).toMatchObject({ state: "failed", message: expect.stringContaining("changed") });

    // The binding is retried by itself. No Page is generated and no Agent is called.
    const [failed] = await readFailedBindings(wikiDir);
    expect(row("a").binding).toMatchObject({ retry: [failed.id] });
    const outcome = await retryBinding({ cwd: root, wikiDir, authority: "human", failed, git: git.git });

    expect(outcome).toMatchObject({ state: "bound", page: true });
    expect((await featureNow(signIn.featureId)).pages).toEqual([{ state: "linked", pageId: row("a").pageId }]);
    expect(agent.calls).toHaveLength(0);
    expect(await readFailedBindings(wikiDir)).toEqual([]);
  });

  describe("a single-Page retry", () => {
    /** A batch whose one row failed, as the Summary shows it before a retry. */
    function seedFailed(): void {
      resetState(root);
      patchState(root, {
        phase: "summary",
        batch: [{ ...queued("x", [signIn.featureId]), status: "failed", error: "old" }],
      });
      newAbortController(root);
    }

    const retry = (generate: GenerateFn) =>
      retryOnePage({ authority: "human", projectPath: root, pageId: "x", agent, cwd: root, wikiDir, generate });

    /** A generation that publishes its Page itself, as the retry path does. */
    const published: GenerateFn = async (): Promise<GenerateResult> => {
      const id = newPageId();
      const page = await preparedCreate({ cwd: root, wikiDir, title: "Signing in", id });
      const written = await writePage("signing-in", page.source, { wikiDir });
      return { ok: true, ...written, url: "/wiki/signing-in", attempts: 1, id, revision: pageRevision(page.source) };
    };

    it("binds the Page it published, with no batch event", async () => {
      seedFailed();

      await retry(published);

      expect(row("x")).toMatchObject({ status: "done", binding: { state: "bound" } });
      expect((await featureNow(signIn.featureId)).pages).toEqual([{ state: "linked", pageId: row("x").pageId }]);
      expect(getState(root).phase).toBe("summary");
    });

    it("binds nothing when the retry fails", async () => {
      seedFailed();
      const before = await mapText();

      await retry(async () => ({ ok: false, phase: "validation", errors: ["no"], attempts: 2 }));

      expect(row("x").status).toBe("failed");
      expect(row("x").binding).toBeUndefined();
      expect(await mapText()).toBe(before);
    });

    it("binds nothing when the generation returned and no Page is on disk", async () => {
      seedFailed();
      const before = await mapText();

      // The function returned success and the row says done. Neither is the Page.
      await retry(async () => ({
        ok: true,
        slug: "signing-in",
        path: pagePath(wikiDir, "signing-in"),
        url: "/wiki/signing-in",
        attempts: 1,
      }));

      expect(row("x").status).toBe("done");
      expect(row("x").binding).toMatchObject({ state: "failed", message: expect.stringContaining("No Page is on disk") });
      expect(await mapText()).toBe(before);
    });

    it("leaves the map byte-identical when a bound row is retried again", async () => {
      seedFailed();
      await retry(published);
      const after = await mapText();

      // The same completion delivered twice: the row is bound, so it is no target.
      await retry(async () => ({
        ok: true,
        slug: "signing-in",
        path: pagePath(wikiDir, "signing-in"),
        url: "/wiki/signing-in",
        attempts: 1,
        id: row("x").pageId,
        revision: row("x").revision,
      }));

      expect(await mapText()).toBe(after);
      expect(row("x").binding).toEqual({ state: "bound" });
    });
  });
});
