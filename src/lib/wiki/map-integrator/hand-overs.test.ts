import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newFeatureId, type FeatureId } from "@/lib/wiki/feature-map/id";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { draftOfMap, type DraftFeature, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap, type ForeignFeatureCheck, type MapWriteInput } from "./integrate";

const NOW = new Date("2026-11-28T09:30:00.000Z");
const SOURCE: Record<string, string> = {
  "src/auth.ts": "export function login() { return 1; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
};
const API = `01M7E2E${"0".repeat(18)}B` as ProjectId;

function feature(key: string, overrides: Partial<DraftFeature> = {}): DraftFeature {
  return {
    ref: { kind: "new", key },
    name: `Feature ${key}`,
    userGoal: `Goal of ${key}.`,
    actor: "A user",
    expectedOutcome: `Outcome of ${key}.`,
    boundary: `Boundary of ${key}.`,
    nonGoals: [],
    domain: null,
    evidence: [{ kind: "symbol", path: "src/search.ts", symbol: "searchWiki" }],
    pages: [],
    stateCharts: { applicability: "not-applicable", reason: "One step." },
    handsOverTo: [],
    verify: false,
    replaces: [],
    ...overrides,
  };
}

function draft(features: DraftFeature[]): FeatureMapDraft {
  return {
    appScope: "A small app.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features,
    removedFeatures: [],
    removedFeatureDomains: [],
  };
}

describe("hand-overs through the Map integrator", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;

  const write = (body: unknown, baseRevision: string, extra: Partial<MapWriteInput> = {}) =>
    integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision,
      draft: body,
      git: git.git,
      now: () => NOW,
      ...extra,
    });

  /** Two Features, `sign-in` handing over to `search`. */
  async function seeded(): Promise<{ map: FeatureMap; revision: string; signIn: FeatureId; search: FeatureId }> {
    const result = await write(
      draft([
        feature("search"),
        feature("sign-in", {
          evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }],
          handsOverTo: [{ feature: { kind: "new", key: "search" } }],
        }),
      ]),
      NO_FEATURE_MAP,
    );
    if (!result.ok) throw new Error(result.message);
    const [search, signIn] = result.map.features;
    return { map: result.map, revision: result.revision, signIn: signIn!.featureId, search: search!.featureId };
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-hand-overs-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) await writeFile(join(root, path), text, "utf8");
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("stores a hand-over to a new Feature by the id it mints, and the loader reads it back", async () => {
    const { map, signIn, search } = await seeded();

    expect(map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([{ featureId: search }]);
    const loaded = await loadFeatureMap(wikiDir);
    expect(loaded).toMatchObject({ status: "ok", storedVersion: 3 });
    if (loaded.status === "ok") expect(loaded.map).toEqual(map);
  });

  it("leaves `handsOverTo` out of the file for a Feature that hands over to nothing", async () => {
    await seeded();
    const text = await readFile(featureMapPath(wikiDir), "utf8");
    expect(text.match(/"handsOverTo"/g)).toHaveLength(1);
  });

  it("keeps every hand-over through a rename of either Feature", async () => {
    const { map, revision, signIn, search } = await seeded();
    const next = draftOfMap(map);
    for (const entry of next.features) entry.name = `${entry.name} (renamed)`;

    const result = await write(next, revision);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([{ featureId: search }]);
  });

  it("refuses a hand-over to a Feature id the map does not hold, and writes nothing", async () => {
    const { map, revision } = await seeded();
    const before = await readFile(featureMapPath(wikiDir), "utf8");
    const next = draftOfMap(map);
    next.features[0]!.handsOverTo = [{ feature: { kind: "existing", featureId: newFeatureId() } }];

    const result = await write(next, revision);

    expect(result).toMatchObject({ ok: false, code: "invalid" });
    if (!result.ok) expect(result.message).toMatch(/is not a Feature this draft holds/);
    expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(before);
  });

  it("takes the hand-overs to a Feature the draft removes along with it", async () => {
    const { map, revision, signIn, search } = await seeded();
    const next = draftOfMap(map);
    next.features = next.features.filter((entry) => entry.ref.kind === "existing" && entry.ref.featureId !== search);
    next.removedFeatures = [search];

    const result = await write(next, revision);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([]);
  });

  describe("to a Feature of another project", () => {
    const target = newFeatureId();
    const handingOver = () => [{ projectId: API, featureId: target }];

    it("is checked when the writer can read that project, and refused when its map holds no such Feature", async () => {
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();
      const missing: ForeignFeatureCheck = async () => "missing";

      const result = await write(next, revision, { foreignFeatures: missing });

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      if (!result.ok) expect(result.message).toMatch(/holds no Feature/);
    });

    it("is refused when that project retired the Feature", async () => {
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();

      const result = await write(next, revision, { foreignFeatures: async () => "retired" });

      expect(result).toMatchObject({ ok: false, code: "invalid" });
    });

    it("is written unverified by a writer that cannot read other projects, and kept by Project id and Feature id", async () => {
      const { map, revision, signIn } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();

      const result = await write(next, revision);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([
        { projectId: API, featureId: target, unverified: true },
      ]);
      const loaded = await loadFeatureMap(wikiDir);
      if (loaded.status === "ok") expect(loaded.map).toEqual(result.map);
    });

    it("is written unverified by the app when that project is not registered here", async () => {
      const { map, revision, signIn } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();

      const result = await write(next, revision, { foreignFeatures: async () => "unchecked" });

      if (!result.ok) throw new Error(result.message);
      expect(result.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([
        { projectId: API, featureId: target, unverified: true },
      ]);
    });

    it("is written verified when the target is held, and an unverified one is cleared once it is", async () => {
      const { map, revision, signIn } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();
      const first = await write(next, revision);
      if (!first.ok) throw new Error(first.message);

      // Still missing: kept, unverified, and the write is not refused for it.
      const missing = await write(draftOfMap(first.map), first.revision, { foreignFeatures: async () => "missing" });
      if (!missing.ok) throw new Error(missing.message);
      expect(missing.changed).toBe(false);

      const held = await write(draftOfMap(first.map), first.revision, { foreignFeatures: async () => "held" });
      if (!held.ok) throw new Error(held.message);
      expect(held.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([
        { projectId: API, featureId: target },
      ]);
    });

    it("is not checked again once the map holds it verified", async () => {
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();
      const first = await write(next, revision, { foreignFeatures: async () => "held" });
      if (!first.ok) throw new Error(first.message);

      let asked = 0;
      const again = draftOfMap(first.map);
      again.features[0]!.name = "Search everything";
      const result = await write(again, first.revision, {
        foreignFeatures: async () => {
          asked += 1;
          return "missing";
        },
      });

      expect(result.ok).toBe(true);
      expect(asked).toBe(0);
    });
  });
});
