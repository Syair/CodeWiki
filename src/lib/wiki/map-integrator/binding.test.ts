import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import { featureMapPath, pagePath } from "@/lib/wiki/store/layout";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { stateChartPage } from "@/test/state-chart-page";
import {
  bindPublished,
  pageRevision,
  readBindingExpectation,
  retryBinding,
  type BindInput,
  type BindingTarget,
} from "./binding";
import { readFailedBindings } from "./binding-store";
import { draftOfMap, type DraftFeature, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap } from "./integrate";

const NOW = new Date("2026-11-18T09:30:00.000Z");

const SOURCE: Record<string, string> = {
  "src/auth.ts": "export function login() { return 1; }\nexport function logout() { return 2; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
};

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
    evidence: [{ kind: "symbol", path: "src/search.ts", symbol: "searchWiki" }],
    pages: [{ state: "pending", description: `A Page that explains ${key}.` }],
    stateCharts: { applicability: "undetermined", reason: "Not examined." },
    handsOverTo: [],
    verify: false,
    replaces: [],
    ...overrides,
  };
}

/** A stamped Page that holds no State chart. */
function plainPage(id: string, title: string): string {
  return stateChartPage(`## ${title}\n\nA Page about ${title}, with no chart.\n`)
    .replace("title: Sign-in", `title: ${title}`)
    .replace("---\n", `---\nid: ${id}\n`);
}

/** `sign-in` waits for a Page and for the chart the fixture Page holds; `search` waits for a Page. */
function firstDraft(): FeatureMapDraft {
  return {
    appScope: "A small app.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [
      feature("sign-in", {
        evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }],
        stateCharts: {
          applicability: "applicable",
          reason: "Signing in has visible steps.",
          // `pendingChartId` of this description is "sign-in", the id of the fixture chart.
          links: [{ state: "pending", description: "Sign in" }],
        },
      }),
      feature("search"),
    ],
    removedFeatures: [],
    removedFeatureDomains: [],
  };
}

describe("binding a Feature to what a publication made", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let pageId: PageId;
  let source: string;
  let map: FeatureMap;
  let signIn: Feature;
  let search: Feature;

  const fileText = () => readFile(featureMapPath(wikiDir), "utf8");
  const current = async (): Promise<FeatureMap> => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(`map is ${load.status}`);
    return load.map;
  };
  const featureNow = async (id: string) => (await current()).features.find((entry) => entry.featureId === id)!;

  const target = (overrides: Partial<BindingTarget> = {}): BindingTarget => ({
    featureId: signIn.featureId,
    slug: "sign-in",
    pageId,
    revision: pageRevision(source),
    linkPage: true,
    ...overrides,
  });

  const bind = async (targets: BindingTarget[], extra: Partial<BindInput> = {}) =>
    bindPublished({
      cwd: root,
      wikiDir,
      authority: "human",
      expectation: await readBindingExpectation(wikiDir),
      targets,
      git: git.git,
      now: () => NOW,
      ...extra,
    });

  /** Change the map the way another writer would, after a run has read its revision. */
  async function moveMap(): Promise<void> {
    const draft = draftOfMap(await current());
    draft.unknowns.push("Whether there is a CLI.");
    const read = await readBindingExpectation(wikiDir);
    const result = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: read.mapRevision,
      draft,
      git: git.git,
      now: () => NOW,
    });
    if (!result.ok) throw new Error(result.message);
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-binding-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) {
      await writeFile(join(root, ...path.split("/")), text, "utf8");
    }
    pageId = newPageId();
    source = stateChartPage().replace("---\n", `---\nid: ${pageId}\n`);
    await writePage("sign-in", source, { wikiDir });
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
    const seeded = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      draft: firstDraft(),
      git: git.git,
      now: () => NOW,
    });
    if (!seeded.ok) throw new Error(seeded.message);
    map = seeded.map;
    [signIn, search] = map.features;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("links the Page and the State chart it holds, in place of the pending links", async () => {
    const result = await bind([target()]);

    expect(result.outcomes).toEqual([{ target: target(), state: "bound", page: true, charts: ["sign-in"] }]);
    const bound = await featureNow(signIn.featureId);
    expect(bound.pages).toEqual([{ state: "linked", pageId }]);
    expect(bound.stateCharts).toMatchObject({
      applicability: "applicable",
      links: [{ state: "linked", ownerPageId: pageId, chartId: "sign-in" }],
    });
    // Nothing else of the map moved: not the other Feature, not the evidence.
    expect(await featureNow(search.featureId)).toEqual(search);
    expect(bound.evidence).toEqual(signIn.evidence);
  });

  it("binds every Page of a batch in one write", async () => {
    const other = newPageId();
    const otherSource = plainPage(other, "Search");
    await writePage("search", otherSource, { wikiDir });

    const result = await bind([
      target(),
      { featureId: search.featureId, slug: "search", pageId: other, revision: pageRevision(otherSource), linkPage: true },
    ]);

    expect(result.outcomes.map((outcome) => outcome.state)).toEqual(["bound", "bound"]);
    expect((await featureNow(search.featureId)).pages).toEqual([{ state: "linked", pageId: other }]);
    expect((await featureNow(signIn.featureId)).pages).toEqual([{ state: "linked", pageId }]);
  });

  it("gives a Feature that waits for no Page the Page as a new link", async () => {
    await bind([target()]);
    const other = newPageId();
    await writePage("more", plainPage(other, "More"), { wikiDir });

    const result = await bind([{ featureId: signIn.featureId, slug: "more", pageId: other, linkPage: true }]);

    expect(result.outcomes[0]).toMatchObject({ state: "bound", page: true, charts: [] });
    expect((await featureNow(signIn.featureId)).pages).toEqual([
      { state: "linked", pageId },
      { state: "linked", pageId: other },
    ]);
  });

  describe("a repeated binding", () => {
    it("leaves the map byte-identical, even with the revision the run started from", async () => {
      const started = await readBindingExpectation(wikiDir);
      await bind([target()], { expectation: started });
      const after = await fileText();

      // The same callback again: its expectation is now stale, and nothing is left to bind.
      const again = await bind([target()], { expectation: started });

      expect(again.outcomes).toEqual([{ target: target(), state: "unchanged" }]);
      expect(await fileText()).toBe(after);
      expect(await readFailedBindings(wikiDir)).toEqual([]);
    });

    it("leaves the map byte-identical when a person retries it", async () => {
      await bind([target()]);
      const after = await fileText();

      const again = await bind([target({ revision: undefined })], {
        expectation: { projectId: null },
      });

      expect(again.outcomes[0].state).toBe("unchanged");
      expect(await fileText()).toBe(after);
    });
  });

  describe("a binding that must not happen", () => {
    const refusedAs = async (code: string, targets: BindingTarget[], extra: Partial<BindInput> = {}) => {
      const before = await fileText();
      const result = await bind(targets, extra);
      expect(result.outcomes.map((outcome) => (outcome.state === "refused" ? outcome.code : outcome.state))).toEqual(
        targets.map(() => code),
      );
      // Nothing was written: the links are still pending, byte for byte.
      expect(await fileText()).toBe(before);
      return result;
    };

    it("refuses a target that was deleted before the binding", async () => {
      await rm(pagePath(wikiDir, "sign-in"));

      await refusedAs("page-missing", [target()]);
      expect((await featureNow(signIn.featureId)).pages).toEqual(signIn.pages);
    });

    it("refuses a Page that a function reported and that is not on disk", async () => {
      await refusedAs("page-missing", [target({ slug: "never-written", pageId: newPageId() })]);
    });

    it("refuses a map that changed since the run started", async () => {
      const started = await readBindingExpectation(wikiDir);
      await moveMap();

      await refusedAs("map-changed", [target()], { expectation: started });
    });

    it("refuses a Page whose content changed after it was published", async () => {
      await refusedAs("page-changed", [target({ revision: pageRevision(`${source}\nAn edit.\n`) })]);
    });

    it("refuses a Page at the slug that is not the one that was published", async () => {
      await refusedAs("page-changed", [target({ pageId: newPageId() })]);
    });

    it("refuses a wiki whose Project id is not the one the run started with", async () => {
      await refusedAs("project-changed", [target()], {
        expectation: { ...(await readBindingExpectation(wikiDir)), projectId: "01JD0000000000000000000000" },
      });
    });

    it("refuses a Feature the map does not hold", async () => {
      await refusedAs("feature-missing", [target({ featureId: "feat_01JD0000000000000000000000" })]);
    });

    it("refuses an Unattended run", async () => {
      await refusedAs("forbidden", [target()], { authority: "unattended" });
    });

    it("refuses a chart-only binding when the Page holds no chart the Feature waits for", async () => {
      const plain = newPageId();
      await writePage("plain", plainPage(plain, "Plain"), { wikiDir });

      await refusedAs("chart-missing", [
        { featureId: signIn.featureId, slug: "plain", pageId: plain, linkPage: false },
      ]);
    });

    it("binds the targets that hold beside one that does not", async () => {
      const result = await bind([target(), { featureId: search.featureId, slug: "gone", linkPage: true }]);

      expect(result.outcomes.map((outcome) => outcome.state)).toEqual(["bound", "refused"]);
      expect((await featureNow(signIn.featureId)).pages).toEqual([{ state: "linked", pageId }]);
      expect((await featureNow(search.featureId)).pages).toEqual(search.pages);
    });
  });

  describe("a State chart enhancement", () => {
    it("links the chart and leaves the Feature's Page links alone", async () => {
      const result = await bind([target({ linkPage: false })]);

      expect(result.outcomes[0]).toMatchObject({ state: "bound", page: false, charts: ["sign-in"] });
      const bound = await featureNow(signIn.featureId);
      expect(bound.pages).toEqual(signIn.pages);
      expect(bound.stateCharts).toMatchObject({
        links: [{ state: "linked", ownerPageId: pageId, chartId: "sign-in" }],
      });
    });
  });

  describe("a binding that failed", () => {
    it("is recorded, and is retried by itself against the map as it is now", async () => {
      const started = await readBindingExpectation(wikiDir);
      await moveMap();
      await bind([target()], { expectation: started });

      const [failed] = await readFailedBindings(wikiDir);
      expect(failed).toMatchObject({
        featureId: signIn.featureId,
        slug: "sign-in",
        pageId,
        linkPage: true,
        code: "map-changed",
        failedAt: NOW.toISOString(),
      });
      // The Page the publication wrote is still there.
      expect(await readFile(pagePath(wikiDir, "sign-in"), "utf8")).toBe(source);

      // The retry takes no Agent: it has no parameter to take one through.
      const outcome = await retryBinding({
        cwd: root,
        wikiDir,
        authority: "human",
        failed,
        git: git.git,
        now: () => NOW,
      });

      expect(outcome).toMatchObject({ state: "bound", page: true, charts: ["sign-in"] });
      expect((await featureNow(signIn.featureId)).pages).toEqual([{ state: "linked", pageId }]);
      expect(await readFailedBindings(wikiDir)).toEqual([]);
    });

    it("stays recorded while the retry is still refused", async () => {
      await rm(pagePath(wikiDir, "sign-in"));
      await bind([target()]);
      const [failed] = await readFailedBindings(wikiDir);

      const outcome = await retryBinding({ cwd: root, wikiDir, authority: "human", failed, git: git.git });

      expect(outcome).toMatchObject({ state: "refused", code: "page-missing" });
      expect(await readFailedBindings(wikiDir)).toHaveLength(1);
    });
  });
});
