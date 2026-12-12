import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit } from "@/test/fake-git";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { _clearImportGraphCache } from "@/lib/wiki/code-graph/graph-source";
import { buildCoverageGraph } from "@/lib/wiki/coverage/coverage";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { listPageFiles } from "@/lib/wiki/store/read";
import { serializeRoutingMap, writeRoutingMap } from "@/lib/wiki/store/routing-map";
import { pageCorpusFingerprint } from "@/lib/wiki/store/wiki-pages";
import { newFeatureId, newFeatureMapId } from "./id";
import { loadFeatureMap } from "./load";
import type { FeatureMap } from "./schema";

/**
 * Map evidence is a second owner of Drift evidence, and it must stay out of
 * everything the Pages feed. The fixture makes a leak visible: the map cites a
 * file no Page cites, so a reader that took the map for Page evidence would
 * move that file's Coverage tier.
 */
describe("a Feature map beside the Pages", () => {
  const SOURCE = ["src/documented.ts", "src/undocumented.ts"];
  const pageId = newPageId();

  let root: string;
  let wikiDir: string;

  const featureMap: FeatureMap = {
    schemaVersion: 4,
    mapId: newFeatureMapId(),
    appScope: "A two-file fixture app.",
    checkedScope: ["src"],
    unknowns: [],
    featureDomains: [],
    features: [
      {
        featureId: newFeatureId(),
        name: "Do the undocumented thing",
        userGoal: "Use what no Page explains.",
        actor: "A user",
        expectedOutcome: "It works.",
        boundary: "One file.",
        nonGoals: [],
        domainId: null,
        handsOverTo: [],
        evidence: [
          { reference: { kind: "file", path: "src/undocumented.ts" }, capture: { state: "uncaptured" } },
        ],
        pages: [{ state: "linked", pageId }],
        stateCharts: { applicability: "undetermined", reason: "Not examined." },
      },
    ],
    retiredFeatures: [],
  };

  /** What the Page walk, a rebuilt Routing map and Coverage each read now. */
  async function whatPageReadersSee(tracked: string[]) {
    _clearImportGraphCache();
    const git = createFakeGit({
      headSha: "sha1",
      dirtyFiles: [],
      files: tracked,
      fileShas: Object.fromEntries(tracked.map((path) => [path, `blob-${path}`])),
    });
    const routingMap = serializeRoutingMap(await writeRoutingMap(wikiDir));
    const { report } = await buildCoverageGraph({ cwd: root, wikiDir }, { git, graphCacheDir: null });
    return {
      pageWalk: await listPageFiles(wikiDir),
      corpusFingerprint: await pageCorpusFingerprint(wikiDir),
      routingMap,
      coverage: report,
    };
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-feature-map-isolation-");
    wikiDir = join(root, WIKI_DIR);
    await mkdir(join(root, "src"), { recursive: true });
    for (const path of SOURCE) {
      await writeFile(join(root, ...path.split("/")), "export const value = 1;\n", "utf8");
    }
    await writePage(
      "documented-module",
      [
        "---",
        `id: ${pageId}`,
        "title: Documented module",
        "type: module",
        "generated_at_sha: sha1",
        "references:",
        "  - kind: file",
        "    path: src/documented.ts",
        "---",
        "",
        "The documented module in prose.",
        "",
      ].join("\n"),
      { wikiDir },
    );
  });

  afterEach(async () => {
    _clearImportGraphCache();
    await rm(root, { recursive: true, force: true });
  });

  it("changes nothing the Page walk, the Routing map or Coverage reads", async () => {
    const before = await whatPageReadersSee(SOURCE);

    await writeFile(featureMapPath(wikiDir), JSON.stringify(featureMap, null, 2), "utf8");
    expect((await loadFeatureMap(wikiDir)).status).toBe("ok");
    const after = await whatPageReadersSee([...SOURCE, `${WIKI_DIR}/feature-map.json`]);

    expect(after).toEqual(before);
    expect(after.pageWalk).toEqual({
      slugs: ["documented-module"],
      skipped: [],
      shadowed: [],
    });
    expect(after.coverage.files.map(({ path, tier }) => [path, tier])).toEqual([
      ["src/documented.ts", "documented"],
      ["src/undocumented.ts", "unmapped"],
    ]);
  });
});
