/**
 * M3 end to end (COD-241): a Feature map is generated, reviewed, written and
 * bound, from each of the three situations a wiki can start in, and through
 * the failures on the way. Every module is the real one: the run store, the
 * proposal check, the Map integrator, the batch and the binding. Only the
 * Agent is a fake, and the Pages a generation would write come from
 * Publication through `preparedCreate`.
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GenerateExecutionResult, GenerateOptions } from "@/lib/wiki/generation/generate-page";
import { isRunInFlight } from "@/lib/runs/run-model";
import type { CategorizationResult } from "@/lib/wiki/categories/categorize-run";
import { loadFeatureMap, readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import {
  approveMapProposal,
  cancelMapRun,
  checkMapRunStart,
  clearMapRuns,
  getMapRun,
  startMapRun,
  type MapRunInput,
  type MapRunSnapshot,
} from "@/lib/wiki/map-generation/map-run";
import type { MapProposal } from "@/lib/wiki/map-generation/proposal";
import { pageRevision, retryBinding } from "@/lib/wiki/map-integrator/binding";
import { readFailedBindings } from "@/lib/wiki/map-integrator/binding-store";
import { draftOfMap } from "@/lib/wiki/map-integrator/draft";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapPath, pagePath } from "@/lib/wiki/store/layout";
import { createFakeAgent } from "@/test/agents";
import { writePage } from "@/test/page-file";
import { preparedCreate } from "@/test/prepared-page";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { retryOnePage, runBatch, type GenerateFn } from "./outline-batch";
import {
  clearOutlineStates,
  getState,
  newAbortController,
  patchState,
  resetState,
  type BatchPageState,
} from "./outline-state";

const SOURCE: Record<string, string> = {
  "README.md": "# Small app\n\nSign in, then search the wiki.\n",
  "package.json": JSON.stringify({ name: "small-app", scripts: { dev: "next dev" } }),
  "src/auth.ts": "export function login() { return 1; }\nexport function logout() { return 2; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
  "src/plan.ts": "export function runBatch() { return 0; }\n",
};

type ProposedFeature = MapProposal["features"][number];

function proposed(key: string, evidence: ProposedFeature["evidence"]): ProposedFeature {
  return {
    key,
    name: `Feature ${key}`,
    userGoal: `Goal of ${key}.`,
    actor: "A reader",
    expectedOutcome: `Outcome of ${key}.`,
    boundary: `Boundary of ${key}.`,
    nonGoals: [],
    domain: null,
    evidence,
    pages: [],
    pagesToWrite: [`A Page that explains ${key}.`],
    stateChart: { applicability: "not-applicable", reason: "A single step with no states." },
  };
}

function proposal(features: ProposedFeature[]): MapProposal {
  return {
    appScope: "A small app with a sign-in and a search.",
    checkedScope: ["Everything under src."],
    unknowns: [],
    domains: [],
    features,
    judgments: [],
  };
}

const SEARCH = proposed("search", [{ path: "src/search.ts", symbol: "searchWiki" }]);
const SIGN_IN = proposed("sign-in", [{ path: "src/auth.ts", symbol: "login" }]);
const PLAN = proposed("plan", [{ path: "src/plan.ts", symbol: "runBatch" }]);

const answer = (value: unknown) => "```json\n" + JSON.stringify(value, null, 2) + "\n```\n";

const skippedCategories = async (): Promise<CategorizationResult> => ({
  ok: true,
  stamped: [],
  rebalance: { ok: true, status: "skipped-small", pageCount: 0 },
});

describe("a Feature map from generation to binding", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;

  const mapText = () => readFile(featureMapPath(wikiDir), "utf8").catch(() => null);
  const pageFiles = async () =>
    (await readdir(wikiDir).catch(() => [] as string[])).filter((file) => file.endsWith(".mdx")).sort();
  const map = async (): Promise<FeatureMap> => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(`map is ${load.status}`);
    return load.map;
  };
  const feature = async (name: string): Promise<Feature> =>
    (await map()).features.find((entry) => entry.name === name)!;
  const row = (id: string) => getState(root).batch.find((page) => page.id === id)!;

  async function settled(): Promise<MapRunSnapshot> {
    for (let i = 0; i < 400; i++) {
      const snapshot = getMapRun(root);
      if (snapshot && !isRunInFlight(snapshot.phase)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the run did not settle");
  }

  /** Run a generation to its review, with the Agent answering `features`. */
  async function generate(trigger: MapRunInput["trigger"], features: ProposedFeature[]): Promise<MapRunSnapshot> {
    const started = startMapRun({
      cwd: root,
      wikiDir,
      agent: createFakeAgent({ respond: answer(proposal(features)) }),
      authority: "human",
      trigger,
      git: git.git,
      sleep: async () => {},
    });
    expect(started.ok).toBe(true);
    return settled();
  }

  const approve = (snapshot: MapRunSnapshot) =>
    approveMapProposal({
      cwd: root,
      wikiDir,
      authority: "human",
      runId: snapshot.id,
      seenRevision: snapshot.baseRevision ?? undefined,
      git: git.git,
    });

  function queued(id: string, features: string[]): BatchPageState {
    return { id, title: id, type: "module", topic: id, features, status: "queued", stdout: "", attempts: 0 };
  }

  /** A generation of a fresh Page titled as its topic, as the batch defers it. */
  function deferred(opts: GenerateOptions): Extract<GenerateExecutionResult, { publication: unknown }> {
    return {
      ok: true,
      attempts: 1,
      publication: async () => {
        const id = newPageId();
        const page = await preparedCreate({ cwd: root, wikiDir, title: opts.topic, id });
        return {
          page,
          landed: (written) => ({
            ok: true as const,
            slug: written.slug,
            path: written.path,
            url: `/wiki/${written.slug}`,
            attempts: 1,
            id,
            revision: pageRevision(page.source),
          }),
        };
      },
    };
  }

  async function batch(pages: BatchPageState[], generateFn: GenerateFn = async (opts) => deferred(opts)): Promise<void> {
    resetState(root);
    patchState(root, { phase: "batching", batch: pages });
    newAbortController(root);
    await runBatch({
      authority: "human",
      projectPath: root,
      agent: createFakeAgent({ respond: "" }),
      cwd: root,
      wikiDir,
      generate: generateFn,
      groupedGeneration: false,
      categorize: skippedCategories,
    });
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-m3-journey-");
    wikiDir = join(root, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) {
      const file = join(root, ...path.split("/"));
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, text, "utf8");
    }
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
  });

  afterEach(async () => {
    clearMapRuns(root);
    clearOutlineStates(root);
    await rm(root, { recursive: true, force: true });
  });

  describe("a wiki with no Pages", () => {
    it("is initialized by bootstrap, never by Discovery, and creates no Page", async () => {
      expect(await checkMapRunStart({ wikiDir, authority: "human", trigger: "discovery" })).toMatchObject({
        ok: false,
        code: "wrong-path",
      });

      const snapshot = await generate("bootstrap", [SEARCH, SIGN_IN]);

      // The run rests at its review, and is found again: nothing is written yet.
      expect(getMapRun(root)).toMatchObject({ id: snapshot.id, phase: "complete", step: "review" });
      expect(await mapText()).toBeNull();
      expect(await approve(snapshot)).toMatchObject({ ok: true, changed: true, captured: 2 });

      expect((await map()).features.map((entry) => entry.name)).toEqual(["Feature search", "Feature sign-in"]);
      expect((await feature("Feature search")).pages).toEqual([
        { state: "pending", description: "A Page that explains search." },
      ]);
      expect(await pageFiles()).toEqual([]);
    });

    it("takes the bootstrap path again when it has a map and still no Pages, and keeps what the map holds", async () => {
      expect(await approve(await generate("bootstrap", [SEARCH]))).toMatchObject({ ok: true });
      const held = await feature("Feature search");
      expect(await checkMapRunStart({ wikiDir, authority: "human", trigger: "discovery" })).toMatchObject({
        ok: false,
        code: "wrong-path",
      });

      const second = await generate("bootstrap", [SIGN_IN]);

      expect(second.proposal?.diff.features.map((change) => `${change.kind} ${change.name}`)).toEqual([
        "added Feature sign-in",
      ]);
      expect(await approve(second)).toMatchObject({ ok: true, changed: true });
      expect(await feature("Feature search")).toEqual(held);
      expect(await pageFiles()).toEqual([]);
    });
  });

  describe("a wiki with Pages and no map", () => {
    beforeEach(async () => {
      const page = await preparedCreate({ cwd: root, wikiDir, title: "Overview" });
      await writePage("overview", page.source, { wikiDir });
    });

    it("goes through Discovery, with no placeholder Page, and binds the Pages a batch then writes", async () => {
      expect(await checkMapRunStart({ wikiDir, authority: "human", trigger: "bootstrap" })).toMatchObject({
        ok: false,
        code: "wrong-path",
      });
      expect(await approve(await generate("discovery", [SEARCH, SIGN_IN]))).toMatchObject({ ok: true });
      expect(await pageFiles()).toEqual(["overview.mdx"]);
      const search = await feature("Feature search");
      const signIn = await feature("Feature sign-in");

      await batch([queued("Searching", [search.featureId]), queued("Signing in", [signIn.featureId])]);

      expect((await feature("Feature search")).pages).toEqual([{ state: "linked", pageId: row("Searching").pageId }]);
      expect((await feature("Feature sign-in")).pages).toEqual([{ state: "linked", pageId: row("Signing in").pageId }]);
      expect(await pageFiles()).toEqual(["overview.mdx", "searching.mdx", "signing-in.mdx"]);
    });

    it("leaves no map when the run is cancelled, and generates again", async () => {
      // An Agent that answers only once the run has been cancelled.
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const agent = createFakeAgent({ respond: answer(proposal([SEARCH])) });
      const invoke = agent.invoke.bind(agent);
      agent.invoke = async (prompt, opts) => {
        await held;
        return invoke(prompt, opts);
      };
      startMapRun({
        cwd: root,
        wikiDir,
        agent,
        authority: "human",
        trigger: "discovery",
        git: git.git,
        sleep: async () => {},
      });
      cancelMapRun(root);
      release();
      expect(await settled()).toMatchObject({ phase: "cancelled", proposal: null });
      expect(await mapText()).toBeNull();

      expect(await approve(await generate("discovery", [SEARCH]))).toMatchObject({ ok: true });
    });

    describe("once the map is written", () => {
      let search: Feature;
      let signIn: Feature;
      let plan: Feature;

      beforeEach(async () => {
        expect(await approve(await generate("discovery", [SEARCH, SIGN_IN, PLAN]))).toMatchObject({ ok: true });
        [search, signIn, plan] = (await map()).features;
      });

      it("binds the Pages that published beside one that failed, then binds that one on its retry", async () => {
        await batch(
          [queued("Searching", [search.featureId]), queued("Signing in", [signIn.featureId])],
          async (opts) =>
            opts.topic === "Signing in"
              ? { ok: false, phase: "validation", errors: ["It did not validate."], attempts: 2 }
              : deferred(opts),
        );

        expect(row("Signing in").status).toBe("failed");
        expect((await feature("Feature search")).pages).toEqual([{ state: "linked", pageId: row("Searching").pageId }]);
        expect((await feature("Feature sign-in")).pages).toEqual(signIn.pages);

        // The retry publishes on its own: no batch event follows it.
        await retryOnePage({
          authority: "human",
          projectPath: root,
          pageId: "Signing in",
          agent: createFakeAgent({ respond: "" }),
          cwd: root,
          wikiDir,
          generate: async (opts) => {
            const id = newPageId();
            const page = await preparedCreate({ cwd: root, wikiDir, title: opts.topic, id });
            const written = await writePage("signing-in", page.source, { wikiDir });
            return { ok: true, ...written, url: "/wiki/signing-in", attempts: 1, id, revision: pageRevision(page.source) };
          },
        });

        expect((await feature("Feature sign-in")).pages).toEqual([
          { state: "linked", pageId: row("Signing in").pageId },
        ]);
      });

      it("writes no link when the batch rolls its Pages back", async () => {
        const before = await mapText();

        await batch([queued("Searching", [search.featureId])], async (opts) => {
          const result = deferred(opts);
          return {
            ...result,
            publication: async () => {
              const write = await result.publication();
              return {
                ...write,
                // Mangled once landed, so reconciliation fails and the batch deletes its Pages.
                landed: async (written) => {
                  await writeFile(written.path, "not a valid CodeWiki page", "utf8");
                  return write.landed(written);
                },
              };
            },
          };
        });

        expect(row("Searching").status).toBe("failed");
        await expect(readFile(pagePath(wikiDir, "searching"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        expect(await mapText()).toBe(before);
      });

      it("refuses the binding when the map was written meanwhile, keeps the Page, and binds on a retry by itself", async () => {
        await batch([queued("Planning", [plan.featureId])], async (opts) => {
          // Another writer changes the map while the batch generates.
          const read = await readFeatureMap(wikiDir);
          if (read.load.status !== "ok" || read.revision === null) throw new Error("no map");
          const moved = await integrateFeatureMap({
            cwd: root,
            wikiDir,
            authority: "human",
            baseRevision: read.revision,
            draft: { ...draftOfMap(read.load.map), unknowns: ["Whether there is a CLI."] },
            git: git.git,
          });
          if (!moved.ok) throw new Error(moved.message);
          return deferred(opts);
        });

        expect(row("Planning")).toMatchObject({ status: "done", binding: { state: "failed" } });
        expect(await pageFiles()).toContain("planning.mdx");
        expect((await feature("Feature plan")).pages).toEqual(plan.pages);

        const [failed] = await readFailedBindings(wikiDir);
        const retry = () => retryBinding({ cwd: root, wikiDir, authority: "human", failed, git: git.git });
        expect(await retry()).toMatchObject({ state: "bound", page: true });
        expect((await feature("Feature plan")).pages).toEqual([{ state: "linked", pageId: row("Planning").pageId }]);

        // The same retry again changes nothing.
        const bound = await mapText();
        expect(await retry()).toMatchObject({ state: "unchanged" });
        expect(await mapText()).toBe(bound);
      });
    });
  });
});
