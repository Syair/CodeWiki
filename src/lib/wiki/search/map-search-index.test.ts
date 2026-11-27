import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import { draftOfMap } from "@/lib/wiki/map-integrator/draft";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { pagePath } from "@/lib/wiki/store/layout";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { stateChartBody } from "@/test/state-chart-page";
import { searchMap } from "./map-search";
import { _clearMapSearchIndexCache, loadMapSearchIndex, type ReadCharts } from "./map-search-index";

const AUTH = "export function login() { return 1; }\nexport function logout() { return 2; }\n";
const OWNER_ID = "01KVVYDKKCYH7BVQH2V7XA6S05";

/** The owner of the fixture chart, which no Feature links. */
const owner =
  `---\nid: ${OWNER_ID}\ntitle: Sign-in screens\ntype: flow\ngenerated_at_sha: abc123\n---\n\n` + stateChartBody();

const readCharts: ReadCharts = async (source) => {
  const read = await checkPageRenderability(source);
  return read.ok ? { ok: true, charts: read.stateCharts } : { ok: false, errors: read.errors };
};

describe("the map search index", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  const loadPages = vi.fn(loadWikiPages);
  const load = () => loadMapSearchIndex(wikiDir, readCharts, { loadPages });

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _clearMapSearchIndexCache();
    loadPages.mockClear();
    root = await scratchDir("codewiki-map-search-index-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(root, "src", "auth.ts"), AUTH, "utf8");
    git = stampingGit({ cwd: root, files: ["src/auth.ts"], dirtyFiles: [] });
    await writePage("sign-in-screens", owner, { wikiDir });

    const written = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      git: git.git,
      draft: {
        appScope: "A small app.",
        checkedScope: [],
        unknowns: [],
        featureDomains: [],
        features: [
          {
            ref: { kind: "new", key: "sign-in" },
            name: "Sign in",
            userGoal: "Get into the app.",
            actor: "A visitor",
            expectedOutcome: "A session.",
            boundary: "The form.",
            nonGoals: [],
            domain: null,
            evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }],
            pages: [],
            stateCharts: { applicability: "undetermined", reason: "Not judged yet." },
            verify: true,
            replaces: [],
          },
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!written.ok) throw new Error(written.message);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("finds a State chart no Feature links, by its task, a state and a transition", async () => {
    const index = await load();
    expect(index.charts.map((chart) => chart.chartId)).toEqual(["sign-in"]);
    expect(searchMap(index, "sign in to the app").charts[0]).toMatchObject({ chartId: "sign-in", focus: null });
    expect(searchMap(index, "spinner").charts[0]!.focus).toEqual({ kind: "state", id: "checking" });
    expect(searchMap(index, "error appears").charts[0]!.focus).toEqual({ kind: "transition", id: "reject" });
  });

  it("does not rebuild for a second read with nothing written in between", async () => {
    const first = await load();
    const second = await load();
    expect(second).toBe(first);
    expect(loadPages).toHaveBeenCalledTimes(1);
  });

  it("drops a chart once the Page that holds it is deleted", async () => {
    expect((await load()).charts).toHaveLength(1);
    await rm(pagePath(wikiDir, "sign-in-screens"));
    expect((await load()).charts).toEqual([]);
    expect(loadPages).toHaveBeenCalledTimes(2);
  });

  it("finds a Feature by the name a Map integrator write gave it, and not by the old one", async () => {
    expect(searchMap(await load(), "sign in").features).toHaveLength(1);

    const read = await readFeatureMap(wikiDir);
    if (read.load.status !== "ok") throw new Error(read.load.status);
    const draft = draftOfMap(read.load.map);
    draft.features[0]!.name = "Log into the workspace";
    const renamed = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: read.revision!,
      git: git.git,
      draft,
    });
    if (!renamed.ok) throw new Error(renamed.message);

    const index = await load();
    expect(searchMap(index, "workspace").features.map((hit) => hit.title)).toEqual(["Log into the workspace"]);
    expect(searchMap(index, "sign in").features).toEqual([]);
  });

  it("indexes the wiki's charts when the Feature map cannot be read", async () => {
    await writeFile(join(wikiDir, "feature-map.json"), "{ not json", "utf8");
    const index = await load();
    expect(index.features).toEqual([]);
    expect(index.charts.map((chart) => chart.chartId)).toEqual(["sign-in"]);
  });
});
