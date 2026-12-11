import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { newFeatureId, type FeatureId } from "@/lib/wiki/feature-map/id";
import { loadFeatureMap, readFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { draftOfMap, type DraftFeature, type FeatureMapDraft } from "./draft";
import {
  integrateFeatureMap,
  withdrawCrossProjectHandOvers,
  type CrossMemberHandOverStore,
  type CrossMemberHandOverWrite,
  type ForeignFeatureCheck,
  type MapWriteInput,
} from "./integrate";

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

// A timed-out write can finish after the next test starts. Bind every helper
// to its own checkout, including writes made after an await.
async function setup({ onTestFinished }: TestContext) {
  const root = await scratchDir("codewiki-hand-overs-");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const wikiDir = join(root, ".codewiki");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(wikiDir, { recursive: true });
  for (const [path, text] of Object.entries(SOURCE)) await writeFile(join(root, path), text, "utf8");
  const git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });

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

  /** The seeded map with `sign-in` also holding a hand-over to API's Feature, as a map written before COD-291 holds it. */
  async function legacy(target: FeatureId, unverified: boolean): Promise<{ map: FeatureMap; revision: string; signIn: FeatureId }> {
    const { map, signIn } = await seeded();
    const held: FeatureMap = {
      ...map,
      features: map.features.map((feature) =>
        feature.featureId === signIn
          ? {
              ...feature,
              handsOverTo: [...feature.handsOverTo, { projectId: API, featureId: target, ...(unverified ? { unverified: true as const } : {}) }],
            }
          : feature,
      ),
    };
    await writeFile(featureMapPath(wikiDir), serializeFeatureMap(held), "utf8");
    const read = await readFeatureMap(wikiDir);
    return { map: held, revision: read.revision!, signIn };
  }

  return { wikiDir, write, seeded, legacy };
}

describe("hand-overs through the Map integrator", () => {
  it("stores a hand-over to a new Feature by the id it mints, and the loader reads it back", async (ctx) => {
    const { seeded, wikiDir } = await setup(ctx);
    const { map, signIn, search } = await seeded();

    expect(map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([{ featureId: search }]);
    const loaded = await loadFeatureMap(wikiDir);
    expect(loaded).toMatchObject({ status: "ok", storedVersion: 3 });
    if (loaded.status === "ok") expect(loaded.map).toEqual(map);
  });

  it("leaves `handsOverTo` out of the file for a Feature that hands over to nothing", async (ctx) => {
    const { seeded, wikiDir } = await setup(ctx);
    await seeded();
    const text = await readFile(featureMapPath(wikiDir), "utf8");
    expect(text.match(/"handsOverTo"/g)).toHaveLength(1);
  });

  it("keeps every hand-over through a rename of either Feature", async (ctx) => {
    const { seeded, write } = await setup(ctx);
    const { map, revision, signIn, search } = await seeded();
    const next = draftOfMap(map);
    for (const entry of next.features) entry.name = `${entry.name} (renamed)`;

    const result = await write(next, revision);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([{ featureId: search }]);
  });

  it("refuses a hand-over to a Feature id the map does not hold, and writes nothing", async (ctx) => {
    const { seeded, write, wikiDir } = await setup(ctx);
    const { map, revision } = await seeded();
    const before = await readFile(featureMapPath(wikiDir), "utf8");
    const next = draftOfMap(map);
    next.features[0]!.handsOverTo = [{ feature: { kind: "existing", featureId: newFeatureId() } }];

    const result = await write(next, revision);

    expect(result).toMatchObject({ ok: false, code: "invalid" });
    if (!result.ok) expect(result.message).toMatch(/is not a Feature this draft holds/);
    expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(before);
  });

  it("takes the hand-overs to a Feature the draft removes along with it", async (ctx) => {
    const { seeded, write } = await setup(ctx);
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

    /** A store that records what it is handed, and refuses with `problems` when given. */
    function recordingStore(problems: string[] = []) {
      const written: CrossMemberHandOverWrite[][] = [];
      const store: CrossMemberHandOverStore = {
        check: async (entries) => problems.map((problem) => `${entries[0]!.at}: ${problem}`),
        write: async (entries) => {
          written.push([...entries]);
        },
      };
      return { store, written };
    }

    it("is checked when the writer can read that project, and refused when its map holds no such Feature", async (ctx) => {
      const { seeded, write } = await setup(ctx);
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();
      const missing: ForeignFeatureCheck = async () => "missing";

      const result = await write(next, revision, { foreignFeatures: missing, crossMember: recordingStore().store });

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      if (!result.ok) expect(result.message).toMatch(/holds no Feature/);
    });

    it("is refused when that project retired the Feature", async (ctx) => {
      const { seeded, write } = await setup(ctx);
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();

      const result = await write(next, revision, { foreignFeatures: async () => "retired", crossMember: recordingStore().store });

      expect(result).toMatchObject({ ok: false, code: "invalid" });
    });

    it("is handed to the Workspace's store after the map is written, and never put in the map", async (ctx) => {
      const { seeded, write, wikiDir } = await setup(ctx);
      const { map, revision, signIn } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();
      const { store, written } = recordingStore();

      const result = await write(next, revision, { crossMember: store });

      if (!result.ok) throw new Error(result.message);
      expect(result.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([]);
      expect(result.crossMember).toEqual([
        { at: "features[1].handsOverTo[0]", from: signIn, to: { projectId: API, featureId: target }, unverified: true },
      ]);
      expect(written).toEqual([result.crossMember]);
      expect(await readFile(featureMapPath(wikiDir), "utf8")).not.toContain(API);
    });

    it("is marked checked when the app finds its target held, and unverified when it cannot look", async (ctx) => {
      const { seeded, write } = await setup(ctx);
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();

      const held = await write(next, revision, { foreignFeatures: async () => "held", crossMember: recordingStore().store });
      if (!held.ok) throw new Error(held.message);
      expect(held.crossMember[0]).toMatchObject({ unverified: false });

      const unchecked = await write(next, held.revision, { foreignFeatures: async () => "unchecked", crossMember: recordingStore().store });
      if (!unchecked.ok) throw new Error(unchecked.message);
      expect(unchecked.crossMember[0]).toMatchObject({ unverified: true });
    });

    it("refuses the write, and writes nothing, when no Workspace can store it", async (ctx) => {
      const { seeded, write, wikiDir } = await setup(ctx);
      const { map, revision } = await seeded();
      const before = await readFile(featureMapPath(wikiDir), "utf8");
      const next = draftOfMap(map);
      next.features[1]!.handsOverTo = handingOver();

      const without = await write(next, revision);
      expect(without).toMatchObject({ ok: false, code: "invalid" });
      if (!without.ok) expect(without.message).toContain("has no Workspace to store it in");

      const { store, written } = recordingStore(["no Workspace on this machine holds both"]);
      const refused = await write(next, revision, { crossMember: store });
      expect(refused).toMatchObject({ ok: false, code: "invalid" });
      if (!refused.ok) expect(refused.message).toContain("features[1].handsOverTo[0]: no Workspace on this machine holds both");
      expect(written).toEqual([]);
      expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(before);
    });

    it("keeps the map written and says so when the Workspace fails to store it afterwards", async (ctx) => {
      const { seeded, write } = await setup(ctx);
      const { map, revision } = await seeded();
      const next = draftOfMap(map);
      next.features[1]!.name = "Sign in again";
      next.features[1]!.handsOverTo = handingOver();
      const failing: CrossMemberHandOverStore = {
        check: async () => [],
        write: async () => {
          throw new Error("The save location is gone.");
        },
      };

      const result = await write(next, revision, { crossMember: failing });

      if (!result.ok) throw new Error(result.message);
      expect(result.changed).toBe(true);
      expect(result.crossMemberProblem).toContain("The save location is gone.");
    });

    it("carries one a map written before the Workspace held them, and clears its mark once the app finds the target", async (ctx) => {
      const { legacy, write } = await setup(ctx);
      const { map, revision, signIn } = await legacy(target, true);

      // Still missing: kept, unverified, and the write is not refused for it, nor handed to a store.
      const missing = await write(draftOfMap(map), revision, { foreignFeatures: async () => "missing" });
      if (!missing.ok) throw new Error(missing.message);
      expect(missing.changed).toBe(false);
      expect(missing.crossMember).toEqual([]);

      const held = await write(draftOfMap(map), revision, { foreignFeatures: async () => "held" });
      if (!held.ok) throw new Error(held.message);
      expect(held.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([
        expect.objectContaining({ featureId: expect.any(String) }),
        { projectId: API, featureId: target },
      ]);
    });

    it("does not check a carried one again once the map holds it verified", async (ctx) => {
      const { legacy, write } = await setup(ctx);
      const { map, revision } = await legacy(target, false);
      let asked = 0;
      const again = draftOfMap(map);
      again.features[0]!.name = "Search everything";
      const result = await write(again, revision, {
        foreignFeatures: async () => {
          asked += 1;
          return "missing";
        },
      });

      expect(result.ok).toBe(true);
      expect(asked).toBe(0);
    });

    it("is taken out of the map by a move's second half, which skips one the map no longer holds", async (ctx) => {
      const { legacy, wikiDir } = await setup(ctx);
      const { revision, signIn } = await legacy(target, true);
      const entry = { from: signIn, to: { projectId: API, featureId: target } };

      const stale = await withdrawCrossProjectHandOvers({ wikiDir, authority: "human", baseRevision: NO_FEATURE_MAP, entries: [entry] });
      expect(stale).toMatchObject({ ok: false, code: "revision-conflict" });
      const refused = await withdrawCrossProjectHandOvers({ wikiDir, authority: "unattended", baseRevision: revision, entries: [entry] });
      expect(refused).toMatchObject({ ok: false, code: "forbidden" });

      const taken = await withdrawCrossProjectHandOvers({ wikiDir, authority: "human", baseRevision: revision, entries: [entry] });
      if (!taken.ok) throw new Error(taken.message);
      expect(taken.removed).toBe(1);
      const loaded = await loadFeatureMap(wikiDir);
      if (loaded.status !== "ok") throw new Error(loaded.status);
      expect(loaded.map.features.find((f) => f.featureId === signIn)?.handsOverTo).toEqual([{ featureId: expect.any(String) }]);

      const again = await withdrawCrossProjectHandOvers({ wikiDir, authority: "human", baseRevision: taken.revision, entries: [entry] });
      expect(again).toMatchObject({ ok: true, removed: 0, revision: taken.revision });
    });
  });
});
