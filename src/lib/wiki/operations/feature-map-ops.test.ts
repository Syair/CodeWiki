import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";
import { featureMapPath } from "@/lib/wiki/store/layout";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { diffLines, editFeatureMapOp, featureMapOp, type FeatureMapEdit } from "./feature-map-ops";

const SOURCE: Record<string, string> = {
  "src/auth.ts": "export function login() { return 1; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
  "src/plan.ts": "export function runBatch() { return 0; }\n",
};
const API = `01M7E2E${"0".repeat(18)}B`;

describe("the Feature map for an Agent", () => {
  let root: string;
  let target: WikiTarget;
  let git: ReturnType<typeof stampingGit>;
  let ids: { signIn: string; search: string };
  let revision: string;

  const edit = (body: Omit<FeatureMapEdit, "baseRevision">, opts: { dryRun?: boolean; base?: string } = {}) =>
    editFeatureMapOp(target, { baseRevision: opts.base ?? revision, ...body }, {
      authority: "direct",
      git: git.git,
      ...(opts.dryRun ? { dryRun: true } : {}),
    });

  beforeEach(async () => {
    root = await scratchDir("codewiki-feature-map-ops-");
    target = { cwd: root, wikiDir: join(root, ".codewiki") };
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(target.wikiDir, { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) await writeFile(join(root, path), text, "utf8");
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
    const feature = (key: string, path: string, symbol: string, handsOverTo: { feature: { kind: "new"; key: string } }[] = []) => ({
      ref: { kind: "new" as const, key },
      name: key === "sign-in" ? "Sign in" : "Search the wiki",
      userGoal: `Goal of ${key}.`,
      actor: "A reader",
      expectedOutcome: `Outcome of ${key}.`,
      boundary: `Boundary of ${key}.`,
      nonGoals: [],
      domain: { kind: "new" as const, key: "using" },
      evidence: [{ kind: "symbol" as const, path, symbol }],
      pages: [],
      stateCharts: { applicability: "not-applicable" as const, reason: "One step." },
      handsOverTo,
      verify: false,
      replaces: [],
    });
    const seeded = await integrateFeatureMap({
      ...target,
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      git: git.git,
      draft: {
        appScope: "A small app.",
        checkedScope: [],
        unknowns: [],
        featureDomains: [{ ref: { kind: "new", key: "using" }, name: "Using the app", parent: null }],
        features: [
          feature("search", "src/search.ts", "searchWiki"),
          feature("sign-in", "src/auth.ts", "login", [{ feature: { kind: "new", key: "search" } }]),
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!seeded.ok) throw new Error(seeded.message);
    revision = seeded.revision;
    ids = { search: seeded.minted.features.search!, signIn: seeded.minted.features["sign-in"]! };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("read", () => {
    it("lists every Feature at a glance with the revision an edit names", async () => {
      expect(await featureMapOp(target)).toEqual({
        status: "ok",
        revision,
        appScope: "A small app.",
        domains: [{ domainId: expect.any(String), name: "Using the app", parentDomainId: null }],
        features: [
          { featureId: ids.search, name: "Search the wiki", domain: "Using the app", userGoal: "Goal of search.", handsOver: 0 },
          { featureId: ids.signIn, name: "Sign in", domain: "Using the app", userGoal: "Goal of sign-in.", handsOver: 1 },
        ],
        unknowns: [],
      });
    });

    it("shows one Feature, found by id or by name, with where it hands over to and where it is reached from", async () => {
      const byName = await featureMapOp(target, { feature: "search the wiki" });
      expect(byName).toMatchObject({
        status: "ok",
        feature: {
          featureId: ids.search,
          evidence: [{ reference: "src/search.ts#searchWiki", captured: true }],
          handsOverTo: [],
          reachedFrom: [{ featureId: ids.signIn, name: "Sign in" }],
          related: [{ featureId: ids.signIn, kinds: ["hand-over"] }],
        },
      });
      expect(await featureMapOp(target, { feature: ids.signIn })).toMatchObject({
        feature: { handsOverTo: [{ featureId: ids.search, name: "Search the wiki" }], reachedFrom: [] },
      });
    });

    it("says so for a Feature the map does not hold, and for a wiki with no map", async () => {
      expect(await featureMapOp(target, { feature: "Nothing" })).toMatchObject({ status: "no-such-feature" });
      await rm(featureMapPath(target.wikiDir));
      expect(await featureMapOp(target)).toMatchObject({ status: "missing" });
    });
  });

  describe("edit", () => {
    it("previews a dry run as the review diff, and writes nothing", async () => {
      const before = await readFile(featureMapPath(target.wikiDir), "utf8");
      const result = await edit({ change: [{ featureId: ids.search, boundary: "Pages only." }] }, { dryRun: true });

      expect(result).toMatchObject({ status: "preview", revision });
      if (result.status === "preview") {
        expect(diffLines(result.diff)).toEqual(["~ Search the wiki", "    Boundary: Boundary of search. → Pages only."]);
      }
      expect(await readFile(featureMapPath(target.wikiDir), "utf8")).toBe(before);
    });

    it("changes text and hand-overs, adds a Feature that hands over, and removes one", async () => {
      const result = await edit({
        change: [{ featureId: ids.signIn, userGoal: "Get into the app.", handsOverTo: [{ feature: "plan" }] }],
        add: [
          {
            key: "plan",
            name: "Plan a batch",
            userGoal: "Plan the next Pages.",
            actor: "A maintainer",
            expectedOutcome: "A batch is planned.",
            boundary: "Planning only.",
            evidence: [{ path: "src/plan.ts", symbol: "runBatch" }],
            handsOverTo: [{ project: API, feature: "01M7E2E000000000000000000F" }],
          },
        ],
        remove: [ids.search],
      });

      expect(result).toMatchObject({ status: "written", changed: true });
      if (result.status !== "written") return;
      const plan = result.minted.plan!;
      const loaded = await loadFeatureMap(target.wikiDir);
      if (loaded.status !== "ok") throw new Error(loaded.status);
      expect(loaded.map.features.map((feature) => feature.name)).toEqual(["Sign in", "Plan a batch"]);
      expect(loaded.map.features[0]).toMatchObject({ userGoal: "Get into the app.", handsOverTo: [{ featureId: plan }] });
      // The Live endpoint never reads the registry: a hand-over to another project is unverified.
      expect(loaded.map.features[1]!.handsOverTo).toEqual([
        { projectId: API, featureId: "01M7E2E000000000000000000F", unverified: true },
      ]);
      expect(loaded.map.retiredFeatures).toMatchObject([{ featureId: ids.search, name: "Search the wiki" }]);
    });

    it("refuses an edit built on another revision, one that names what the map does not hold, and an ill-formed one", async () => {
      expect(await edit({ change: [{ featureId: ids.search, boundary: "B." }] }, { base: "sha256:old" })).toMatchObject({
        status: "refused",
        code: "revision-conflict",
      });
      expect(await edit({ change: [{ featureId: "01JNOSUCHFEATURE00000000000", boundary: "B." }] })).toMatchObject({
        status: "refused",
        code: "invalid",
        problems: [expect.stringContaining("holds no Feature with the id 01JNOSUCHFEATURE00000000000")],
      });
      expect(await edit({ change: [{ featureId: ids.signIn, handsOverTo: [{ feature: "nowhere" }] }] })).toMatchObject({
        status: "refused",
        code: "invalid",
      });
      expect(await edit({ add: [{ key: "Not A Key" } as never] })).toMatchObject({ status: "refused", code: "invalid" });
    });

    it("refuses an Unattended caller: nobody would have seen what it asserted", async () => {
      const result = await editFeatureMapOp(
        target,
        { baseRevision: revision, change: [{ featureId: ids.search, boundary: "B." }] },
        { authority: "unattended", git: git.git },
      );
      expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    });
  });
});
