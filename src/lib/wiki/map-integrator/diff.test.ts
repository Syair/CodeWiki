import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { addedItem, diffFeatureMap, featureItem, isEmptyDiff, withoutItems } from "./diff";
import { draftOfMap, type DraftFeature, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap } from "./integrate";

const SOURCE: Record<string, string> = {
  "src/auth.ts": "export function login() { return 1; }\nexport function logout() { return 2; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
  "src/plan.ts": "export function runBatch() { return 0; }\n",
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

describe("the diff of a Feature map draft", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let map: FeatureMap;
  let revision: string;

  const write = (draft: FeatureMapDraft, baseRevision: string) =>
    integrateFeatureMap({ cwd: root, wikiDir, authority: "human", baseRevision, draft, git: git.git });
  const fileText = () => readFile(featureMapPath(wikiDir), "utf8");
  const byName = (name: string) => map.features.find((entry) => entry.name === name)!;

  /** A draft on the seeded map: one Feature changed, one split in two, one added in a new Feature domain. */
  function proposal(): FeatureMapDraft {
    const draft = draftOfMap(map);
    const search = byName("Feature search").featureId;
    const signIn = draft.features.find((entry) => entry.name === "Feature sign-in")!;
    signIn.userGoal = "Get into the app.";
    signIn.evidence.push({ kind: "symbol", path: "src/auth.ts", symbol: "logout" });
    signIn.stateCharts = {
      applicability: "applicable",
      reason: "Signing in has visible steps.",
      links: [{ state: "pending", description: "Signing in" }],
    };
    draft.features = draft.features.filter((entry) => entry.name !== "Feature search");
    draft.removedFeatures = [search];
    draft.featureDomains.push({ ref: { kind: "new", key: "planning" }, name: "Planning", parent: null });
    draft.features.push(
      feature("find", { replaces: [search] }),
      feature("browse", { replaces: [search] }),
      feature("plan", {
        domain: { kind: "new", key: "planning" },
        evidence: [{ kind: "symbol", path: "src/plan.ts", symbol: "runBatch" }],
      }),
    );
    draft.unknowns.push("Whether there is a CLI.");
    return draft;
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-map-diff-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) {
      await writeFile(join(root, ...path.split("/")), text, "utf8");
    }
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
    const seeded = await write(
      {
        appScope: "A small app.",
        checkedScope: ["Everything under src."],
        unknowns: [],
        featureDomains: [{ ref: { kind: "new", key: "using" }, name: "Using the app", parent: null }],
        features: [
          feature("search", { domain: { kind: "new", key: "using" } }),
          feature("sign-in", { evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }] }),
          feature("export"),
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
      NO_FEATURE_MAP,
    );
    if (!seeded.ok) throw new Error(seeded.message);
    map = seeded.map;
    revision = seeded.revision;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("is empty for the draft that writes the map back as it is", () => {
    expect(isEmptyDiff(diffFeatureMap(map, draftOfMap(map)))).toBe(true);
  });

  it("shows a first map as Features added, with their evidence and links", () => {
    const draft: FeatureMapDraft = {
      appScope: "A small app.",
      checkedScope: ["README.md"],
      unknowns: [],
      featureDomains: [],
      features: [feature("search")],
      removedFeatures: [],
      removedFeatureDomains: [],
    };

    expect(diffFeatureMap(null, draft)).toEqual({
      features: [
        {
          kind: "added",
          item: addedItem("search"),
          name: "Feature search",
          userGoal: "Goal of search.",
          domain: null,
          evidence: ["src/search.ts#searchWiki"],
          links: ["Page to write: A Page that explains search."],
          stateChart: "undetermined. Not examined.",
          replaces: [],
        },
      ],
      featureDomains: [],
      appScope: null,
      checkedScope: { added: ["README.md"], removed: [] },
      unknowns: { added: [], removed: [] },
    });
  });

  it("shows each added, changed and removed Feature of a proposal on an existing map", () => {
    const diff = diffFeatureMap(map, proposal());

    expect(diff.features.map((change) => `${change.kind} ${change.name}`)).toEqual([
      "changed Feature sign-in",
      "added Feature find",
      "added Feature browse",
      "added Feature plan",
      "removed Feature search",
    ]);
    // Feature export is not in the diff: the draft keeps it as it is.
    expect(diff.features[0]).toEqual({
      kind: "changed",
      item: featureItem(byName("Feature sign-in").featureId),
      featureId: byName("Feature sign-in").featureId,
      name: "Feature sign-in",
      fields: [
        { field: "User goal", before: "Goal of sign-in.", after: "Get into the app." },
        {
          field: "State chart",
          before: "undetermined. Not examined.",
          after: "applicable. Signing in has visible steps.",
        },
      ],
      evidence: { added: ["src/auth.ts#logout"], removed: [] },
      reverified: false,
      links: { added: ["State chart to write: Signing in"], removed: [] },
    });
    expect(diff.features[3]).toMatchObject({ kind: "added", domain: "Planning" });
    expect(diff.featureDomains).toEqual([{ kind: "added", name: "Planning", parent: null }]);
    expect(diff.unknowns).toEqual({ added: ["Whether there is a CLI."], removed: [] });
  });

  it("shows a split, a merge and a plain removal as removals, never as a rename", () => {
    const split = diffFeatureMap(map, proposal()).features.at(-1);
    expect(split).toEqual({
      kind: "removed",
      item: featureItem(byName("Feature search").featureId),
      featureId: byName("Feature search").featureId,
      name: "Feature search",
      how: "split",
      successors: ["Feature find", "Feature browse"],
    });
    // The parts say what they take the place of.
    expect(diffFeatureMap(map, proposal()).features[1]).toMatchObject({ kind: "added", replaces: ["Feature search"] });

    const merged = draftOfMap(map);
    const gone = [byName("Feature search").featureId, byName("Feature export").featureId];
    merged.features = [
      ...merged.features.filter((entry) => entry.name === "Feature sign-in"),
      feature("find-and-export", { replaces: gone }),
    ];
    merged.removedFeatures = gone;
    expect(diffFeatureMap(map, merged).features.filter((change) => change.kind === "removed")).toMatchObject([
      { name: "Feature search", how: "merged", successors: ["Feature find-and-export"] },
      { name: "Feature export", how: "merged", successors: ["Feature find-and-export"] },
    ]);

    const dropped = draftOfMap(map);
    dropped.features = dropped.features.filter((entry) => entry.name !== "Feature export");
    dropped.removedFeatures = [byName("Feature export").featureId];
    expect(diffFeatureMap(map, dropped).features).toMatchObject([
      { kind: "removed", name: "Feature export", how: "removed", successors: [] },
    ]);
  });

  it("names every Feature a draft removes, so none is removed unseen", () => {
    const draft = proposal();
    const shown = diffFeatureMap(map, draft).features.flatMap((change) =>
      change.kind === "removed" ? [change.featureId] : [],
    );

    expect(shown).toEqual(draft.removedFeatures);
  });

  it("shows a rename as a change of one Feature, on the id it keeps", () => {
    const draft = draftOfMap(map);
    draft.features[0].name = "Find a Page";

    expect(diffFeatureMap(map, draft).features).toMatchObject([
      {
        kind: "changed",
        featureId: map.features[0].featureId,
        fields: [{ field: "Name", before: "Feature search", after: "Find a Page" }],
      },
    ]);
  });

  it("shows a hand-over as a link, named by the Feature it reaches", () => {
    const draft = draftOfMap(map);
    const signIn = draft.features.find((entry) => entry.name === "Feature sign-in")!;
    const search = byName("Feature search").featureId;
    const api = `01M7E2E${"0".repeat(18)}B` as ProjectId;
    const [token, gone] = ["F", "G"].map((letter) => `01M7E2E${"0".repeat(18)}${letter}` as FeatureId);
    signIn.handsOverTo = [
      { feature: { kind: "existing", featureId: search } },
      { feature: { kind: "new", key: "plan" } },
      { projectId: api, featureId: token! },
      { projectId: api, featureId: gone! },
    ];
    draft.features.push(feature("plan", { name: "Plan a batch" }));
    const names = (projectId: string, featureId: string) =>
      projectId === api && featureId === token ? "Issue a token" : null;

    expect(diffFeatureMap(map, draft, names).features[0]).toMatchObject({
      kind: "changed",
      name: "Feature sign-in",
      links: {
        added: [
          "Hands over to “Feature search”",
          "Hands over to “Plan a batch”",
          "Hands over to “Issue a token” in another project",
          `Hands over to Feature 01M7E2E000000000000000000G of project ${api}`,
        ],
        removed: [],
      },
    });
  });

  describe("an approval", () => {
    it("writes exactly what the diff showed", async () => {
      const draft = proposal();
      const diff = diffFeatureMap(map, draft);

      const result = await write(draft, revision);

      if (!result.ok) throw new Error(result.message);
      expect(result.map.features.map((entry) => entry.name).sort()).toEqual([
        "Feature browse",
        "Feature export",
        "Feature find",
        "Feature plan",
        "Feature sign-in",
      ]);
      expect(diff.features).toHaveLength(5);
      // Written, the proposal leaves nothing more to show.
      expect(isEmptyDiff(diffFeatureMap(result.map, draftOfMap(result.map)))).toBe(true);
      expect(result.map.retiredFeatures).toMatchObject([{ name: "Feature search" }]);
    });

    it("leaves a declined addition out, and the Feature domain it alone would have filled", async () => {
      const draft = withoutItems(proposal(), map, new Set([addedItem("plan")]));

      expect(diffFeatureMap(map, draft).featureDomains).toEqual([]);
      const result = await write(draft, revision);
      if (!result.ok) throw new Error(result.message);
      expect(result.map.features.map((entry) => entry.name)).not.toContain("Feature plan");
      expect(result.map.featureDomains.map((domain) => domain.name)).toEqual(["Using the app"]);
    });

    it("takes the hand-overs to a declined addition out with it", async () => {
      const draft = proposal();
      const signIn = draft.features.find((entry) => entry.name === "Feature sign-in")!;
      signIn.handsOverTo = [{ feature: { kind: "new", key: "plan" } }, { feature: { kind: "new", key: "find" } }];

      const rest = withoutItems(draft, map, new Set([addedItem("plan")]));

      expect(rest.features.find((entry) => entry.name === "Feature sign-in")?.handsOverTo).toEqual([
        { feature: { kind: "new", key: "find" } },
      ]);
      expect(await write(rest, revision)).toMatchObject({ ok: true });
    });

    it("puts a declined change back as the map holds it", async () => {
      const signIn = byName("Feature sign-in");
      const draft = withoutItems(proposal(), map, new Set([featureItem(signIn.featureId)]));

      expect(diffFeatureMap(map, draft).features.some((change) => change.kind === "changed")).toBe(false);
      const result = await write(draft, revision);
      if (!result.ok) throw new Error(result.message);
      expect(result.map.features.find((entry) => entry.featureId === signIn.featureId)).toEqual(signIn);
    });

    it("keeps a Feature whose removal is declined, and nothing then claims to replace it", async () => {
      const search = byName("Feature search");
      const draft = withoutItems(proposal(), map, new Set([featureItem(search.featureId)]));

      const diff = diffFeatureMap(map, draft);
      expect(diff.features.some((change) => change.kind === "removed")).toBe(false);
      expect(diff.features.filter((change) => change.kind === "added")).toMatchObject([
        { name: "Feature find", replaces: [] },
        { name: "Feature browse", replaces: [] },
        { name: "Feature plan", replaces: [] },
      ]);
      const result = await write(draft, revision);
      if (!result.ok) throw new Error(result.message);
      expect(result.map.features.find((entry) => entry.featureId === search.featureId)).toEqual(search);
      expect(result.map.retiredFeatures).toEqual([]);
    });

    it("writes nothing when every item is declined", async () => {
      const draft = proposal();
      const before = await fileText();
      const all = new Set(diffFeatureMap(map, draft).features.map((change) => change.item));
      const rest = withoutItems(draft, map, all);
      // The scope lines are not items: without them the draft is the map again.
      rest.unknowns = [...map.unknowns];

      expect(isEmptyDiff(diffFeatureMap(map, rest))).toBe(true);
      expect(await write(rest, revision)).toMatchObject({ ok: true, changed: false });
      expect(await fileText()).toBe(before);
    });
  });
});
