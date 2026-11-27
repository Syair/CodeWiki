import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { recordDissolvedPages } from "@/lib/wiki/store/page-successors";
import { _resetPlacementMemoForTests } from "@/lib/wiki/placement/evidence-placement";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { stateChartBody } from "@/test/state-chart-page";
import { integrateFeatureMap } from "./integrate";
import { applySuccessorBinding, previewSuccessorBinding, type SuccessorLink } from "./successor-binding";

const CHART = "sign-in";

const pageSource = (id: PageId, title: string, body = "Body.\n") =>
  `---\nid: ${id}\ntitle: ${title}\ntype: flow\ngenerated_at_sha: abc123\n---\n\n${body}`;

describe("binding a Feature's link to the successor of a dissolved Page", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let feature: Feature;
  const ids = { gone: "" as PageId, successor: "" as PageId, other: "" as PageId };

  const currentFeature = async () => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(load.status);
    return load.map.features[0]!;
  };
  const scope = (link: SuccessorLink) => ({
    cwd: root,
    wikiDir,
    authority: "human" as const,
    featureId: feature.featureId,
    link,
    git: git.git,
  });
  /** Review the binding, then approve it against the revision the review was shown. */
  const bindThrough = async (link: SuccessorLink) => {
    const preview = await previewSuccessorBinding(scope(link));
    if (!preview.ok || preview.state !== "bind") throw new Error(JSON.stringify(preview));
    return applySuccessorBinding({ ...scope(link), seenRevision: preview.revision });
  };
  /** What a structural change leaves: the gone Page off the disk, and its successor recorded. */
  const dissolve = async (successor: PageId | null) => {
    await rm(join(wikiDir, "gone.mdx"));
    await recordDissolvedPages(wikiDir, [{ pageId: ids.gone, title: "Gone", successor }], new Date());
  };

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    root = await scratchDir("codewiki-successor-binding-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(root, "src", "auth.ts"), "export function login() { return 1; }\n", "utf8");
    git = stampingGit({ cwd: root, files: ["src/auth.ts"], dirtyFiles: [] });

    ids.gone = newPageId();
    ids.successor = newPageId();
    ids.other = newPageId();
    await writePage("gone", pageSource(ids.gone, "Gone", stateChartBody()), { wikiDir });
    await writePage("successor", pageSource(ids.successor, "Successor", stateChartBody()), { wikiDir });
    await writePage("other", pageSource(ids.other, "Other"), { wikiDir });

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
            userGoal: "Sign in.",
            actor: "A visitor",
            expectedOutcome: "Signed in.",
            boundary: "The form.",
            nonGoals: [],
            domain: null,
            evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }],
            pages: [
              { state: "linked", pageId: ids.gone },
              { state: "linked", pageId: ids.other },
            ],
            stateCharts: {
              applicability: "applicable",
              reason: "It has states.",
              links: [{ state: "linked", ownerPageId: ids.gone, chartId: CHART }],
            },
            verify: true,
            replaces: [],
          },
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!written.ok) throw new Error(written.message);
    feature = written.map.features[0]!;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("binds a Page link to the recorded successor through the Map integrator, and a second time writes nothing", async () => {
    await dissolve(ids.successor);

    const preview = await previewSuccessorBinding(scope({ kind: "page", pageId: ids.gone }));
    expect(preview).toMatchObject({ ok: true, state: "bind", successor: { pageId: ids.successor, title: "Successor" } });

    const applied = await bindThrough({ kind: "page", pageId: ids.gone });
    expect(applied).toMatchObject({ ok: true, state: "bound", successor: { pageId: ids.successor } });
    expect((await currentFeature()).pages).toEqual([
      { state: "linked", pageId: ids.successor },
      { state: "linked", pageId: ids.other },
    ]);

    // Already bound: left alone before the revision is even compared.
    const bytes = await readFile(featureMapPath(wikiDir), "utf8");
    const again = await applySuccessorBinding({
      ...scope({ kind: "page", pageId: ids.gone }),
      seenRevision: "an old revision",
    });
    expect(again).toMatchObject({ ok: true, state: "unchanged" });
    expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(bytes);
  });

  it("keeps one link when the Feature already links the successor", async () => {
    await rm(join(wikiDir, "gone.mdx"));
    await recordDissolvedPages(wikiDir, [{ pageId: ids.gone, title: "Gone", successor: ids.other }], new Date());

    expect(await bindThrough({ kind: "page", pageId: ids.gone })).toMatchObject({ ok: true, state: "bound" });
    expect((await currentFeature()).pages).toEqual([{ state: "linked", pageId: ids.other }]);
  });

  it("refuses when the map changed after the binding was shown, and writes nothing", async () => {
    await dissolve(ids.successor);
    const bytes = await readFile(featureMapPath(wikiDir), "utf8");

    const applied = await applySuccessorBinding({
      ...scope({ kind: "page", pageId: ids.gone }),
      seenRevision: "a revision the map no longer has",
    });
    expect(applied).toMatchObject({ ok: false, code: "revision-conflict" });
    expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(bytes);
  });

  it("has nothing to bind to for a Page deleted with no successor", async () => {
    await dissolve(null);
    expect(await previewSuccessorBinding(scope({ kind: "page", pageId: ids.gone }))).toMatchObject({
      ok: false,
      code: "conflict",
      message: expect.stringContaining("recorded no Page"),
    });
  });

  it("refuses a Page that is still in the wiki", async () => {
    await recordDissolvedPages(wikiDir, [{ pageId: ids.gone, title: "Gone", successor: ids.successor }], new Date());
    expect(await previewSuccessorBinding(scope({ kind: "page", pageId: ids.gone }))).toMatchObject({
      ok: false,
      code: "conflict",
    });
  });

  it("moves a State chart link to a successor that holds a chart of the same id", async () => {
    await dissolve(ids.successor);
    expect(await bindThrough({ kind: "chart", ownerPageId: ids.gone, chartId: CHART })).toMatchObject({
      ok: true,
      state: "bound",
    });
    const charts = (await currentFeature()).stateCharts;
    expect(charts.applicability === "applicable" && charts.links).toEqual([
      { state: "linked", ownerPageId: ids.successor, chartId: CHART },
    ]);
  });

  it("refuses to move a State chart link to a successor that holds no chart of that id", async () => {
    await rm(join(wikiDir, "gone.mdx"));
    await recordDissolvedPages(wikiDir, [{ pageId: ids.gone, title: "Gone", successor: ids.other }], new Date());
    expect(
      await previewSuccessorBinding(scope({ kind: "chart", ownerPageId: ids.gone, chartId: CHART })),
    ).toMatchObject({
      ok: false,
      code: "conflict",
      message: expect.stringContaining(`holds no State chart ${CHART}`),
    });
  });

  it("is refused to a caller that may not write the Feature map", async () => {
    await dissolve(ids.successor);
    expect(
      await previewSuccessorBinding({ ...scope({ kind: "page", pageId: ids.gone }), authority: "unattended" }),
    ).toMatchObject({ ok: false, code: "forbidden" });
  });
});
