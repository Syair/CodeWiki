import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeMap } from "@/lib/drift/map-verdict";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { _resetPlacementMemoForTests, openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { integrateFeatureMap } from "./integrate";
import {
  applyStructuralRepair,
  parseRepairReference,
  previewStructuralRepair,
  type StructuralRepair,
} from "./structural-repair";

const AUTH = "export function login() { return 1; }\nexport function logout() { return 2; }\n";
const PLAN = "export function plan() { return 3; }\n";
const EXPORT = "export function exportAll() { return 4; }\n";

const draftFeature = (key: string, name: string, evidence: [path: string, symbol: string][]) => ({
  ref: { kind: "new" as const, key },
  name,
  userGoal: `Goal of ${name}.`,
  actor: "A visitor",
  expectedOutcome: `Outcome of ${name}.`,
  boundary: `Boundary of ${name}.`,
  nonGoals: [],
  domain: null,
  evidence: evidence.map(([path, symbol]) => ({ kind: "symbol" as const, path, symbol })),
  pages: [],
  stateCharts: { applicability: "not-applicable" as const, reason: "One step." },
  verify: true,
  replaces: [],
});

describe("the structural repair", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let signIn: Feature;
  let planning: Feature;
  let exporting: Feature;

  const mapFile = () => readFile(featureMapPath(wikiDir), "utf8");
  const currentMap = async () => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(load.status);
    return load.map;
  };
  const verdicts = async () => {
    const placement = await openEvidencePlacement({ cwd: root, wikiDir }, { git: git.git });
    return judgeMap(await currentMap(), { cwd: root, placement });
  };

  const scope = (featureId: string, repair: StructuralRepair) => ({
    cwd: root,
    wikiDir,
    authority: "human" as const,
    featureId,
    repair,
    git: git.git,
  });

  /** Review the repair, then approve it against the revision the review was shown. */
  async function repairThrough(featureId: string, repair: StructuralRepair) {
    const preview = await previewStructuralRepair(scope(featureId, repair));
    if (!preview.ok) throw new Error(preview.message);
    return { preview, applied: await applyStructuralRepair({ ...scope(featureId, repair), seenRevision: preview.revision }) };
  }

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    root = await scratchDir("codewiki-structural-repair-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(root, "src", "auth.ts"), AUTH, "utf8");
    await writeFile(join(root, "src", "plan.ts"), PLAN, "utf8");
    await writeFile(join(root, "src", "export.ts"), EXPORT, "utf8");
    git = stampingGit({ cwd: root, files: ["src/auth.ts", "src/plan.ts", "src/export.ts"], dirtyFiles: [] });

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
          draftFeature("sign-in", "Sign in", [
            ["src/auth.ts", "login"],
            ["src/auth.ts", "logout"],
          ]),
          draftFeature("plan", "Plan", [["src/plan.ts", "plan"]]),
          draftFeature("export", "Export", [["src/export.ts", "exportAll"]]),
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!written.ok) throw new Error(written.message);
    [signIn, planning, exporting] = written.map.features;
    // `login` is renamed and `exportAll` is gone: both Features read Broken.
    await writeFile(join(root, "src", "auth.ts"), AUTH.replace("login", "signIn"), "utf8");
    await writeFile(join(root, "src", "export.ts"), "export const nothing = 0;\n", "utf8");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const range = "src/auth.ts#L1-1";
  const replaceRange = { kind: "replace", reference: range, with: "src/auth.ts#signIn" } as const;

  async function addRange() {
    const { applied } = await repairThrough(planning.featureId, { kind: "add", reference: range });
    expect(applied).toMatchObject({ ok: true, captured: 1 });
    expect((await verdicts())[planning.featureId]!.state).toBe("fresh");
  }

  it("reviews a shifted line range and replaces just that capture at HEAD", async () => {
    await addRange();
    await writeFile(join(root, "src", "auth.ts"), "// moved\n" + AUTH.replace("login", "signIn"));
    expect((await verdicts())[planning.featureId]!.state).toBe("stale");
    const before = await mapFile();
    const request = scope(planning.featureId, replaceRange);
    const review = await previewStructuralRepair(request);
    if (!review.ok) throw new Error(review.message);
    expect(await mapFile()).toBe(before);
    expect(review.changes).toMatchObject([{
      evidence: { added: [replaceRange.with], removed: [range] }, reverified: false,
    }]);
    expect(review.capture).toMatchObject({ commit: git.head.slice(0, 12), clean: true });
    expect(await applyStructuralRepair({ ...request, seenRevision: review.revision })).toMatchObject({ ok: true, captured: 1 });
    const repaired = findFeature(await currentMap(), planning.featureId)!;
    expect(repaired.evidence[0]).toEqual(planning.evidence[0]);
    expect(repaired.evidence[1]).toMatchObject({
      reference: { kind: "symbol", path: "src/auth.ts", symbol: "signIn" },
      capture: { state: "captured", snapshot: review.capture },
    });
    expect((await verdicts())[planning.featureId]!.state).toBe("fresh");
  });

  it("replaces a Fresh range with a range without refreshing a Stale neighbor", async () => {
    await addRange();
    await writeFile(join(root, "src", "plan.ts"), PLAN.replace("3", "30"));
    const { applied } = await repairThrough(planning.featureId, { ...replaceRange, with: "src/auth.ts#L2-2" });
    expect(applied).toMatchObject({ ok: true, captured: 1 });
    const judged = (await verdicts())[planning.featureId]!;
    expect(judged.evidence.map(item => item.status)).toEqual(["stale", "fresh"]);
    expect(judged.state).toBe("stale");
  });

  it("refuses a range replacement if the map changed after review", async () => {
    await addRange();
    const request = scope(planning.featureId, replaceRange);
    const review = await previewStructuralRepair(request);
    if (!review.ok) throw new Error(review.message);
    await repairThrough(exporting.featureId, { kind: "retire", successors: [] });
    const before = await mapFile();
    expect(await applyStructuralRepair({ ...request, seenRevision: review.revision }))
      .toMatchObject({ ok: false, code: "revision-conflict" });
    expect(await mapFile()).toBe(before);
  });

  it("does not remove a resolving range or replace a resolving file or symbol even when another Reference is Broken", async () => {
    for (const reference of [range, "src/plan.ts"]) {
      await repairThrough(signIn.featureId, { kind: "add", reference });
    }
    const before = await mapFile();
    for (const stale of [false, true]) {
      if (stale) {
        await writeFile(join(root, "src", "plan.ts"), PLAN.replace("3", "30"));
        await writeFile(join(root, "src", "auth.ts"), AUTH.replace("login", "signIn").replace("2", "20"));
      }
      for (const reference of ["src/plan.ts", "src/auth.ts#logout"]) {
        expect(await previewStructuralRepair(scope(signIn.featureId, { ...replaceRange, reference })))
          .toMatchObject({ ok: false, code: "invalid" });
      }
      expect(await previewStructuralRepair(scope(signIn.featureId, { kind: "remove", reference: range })))
        .toMatchObject({ ok: false, code: "invalid" });
    }
    expect(await mapFile()).toBe(before);
  });

  it("replaces a Broken Reference with one the reader names, captures only it, and leaves every other capture alone", async () => {
    expect((await verdicts())[signIn.featureId]!.state).toBe("broken");
    const others = (await currentMap()).features.filter((f) => f.featureId !== signIn.featureId);

    const { preview, applied } = await repairThrough(signIn.featureId, {
      kind: "replace",
      reference: "src/auth.ts#login",
      with: "src/auth.ts#signIn",
    });

    expect(preview.changes).toEqual([
      expect.objectContaining({
        kind: "changed",
        featureId: signIn.featureId,
        fields: [],
        evidence: { added: ["src/auth.ts#signIn"], removed: ["src/auth.ts#login"] },
        reverified: false,
      }),
    ]);
    expect(applied).toMatchObject({ ok: true, captured: 1 });

    const after = await currentMap();
    const repaired = findFeature(after, signIn.featureId)!;
    expect(repaired.evidence.map((entry) => entry.reference)).toEqual([
      { kind: "symbol", path: "src/auth.ts", symbol: "signIn" },
      { kind: "symbol", path: "src/auth.ts", symbol: "logout" },
    ]);
    // The Reference it kept holds its capture byte for byte.
    expect(repaired.evidence[1]).toEqual(signIn.evidence[1]);
    expect(after.features.filter((f) => f.featureId !== signIn.featureId)).toEqual(others);
    expect((await verdicts())[signIn.featureId]!.state).toBe("fresh");
  });

  it("refuses a replacement that does not resolve, and writes nothing", async () => {
    const before = await mapFile();
    const preview = await previewStructuralRepair(
      scope(signIn.featureId, { kind: "replace", reference: "src/auth.ts#login", with: "src/auth.ts#logIn" }),
    );
    expect(preview).toMatchObject({ ok: false, code: "invalid" });
    expect(await mapFile()).toBe(before);
  });

  it("never touches a Reference that does not read Broken", async () => {
    const preview = await previewStructuralRepair(scope(signIn.featureId, { kind: "remove", reference: "src/auth.ts#logout" }));
    expect(preview).toMatchObject({ ok: false, code: "invalid" });
  });

  it("removes a Broken Reference when the Feature keeps another", async () => {
    const { preview, applied } = await repairThrough(signIn.featureId, { kind: "remove", reference: "src/auth.ts#login" });
    expect(preview.changes[0]).toMatchObject({ evidence: { added: [], removed: ["src/auth.ts#login"] } });
    expect(applied).toMatchObject({ ok: true, captured: 0 });
    expect(findFeature(await currentMap(), signIn.featureId)!.evidence).toEqual([signIn.evidence[1]]);
  });

  it("refuses to remove a Feature's last Reference and points to retiring it", async () => {
    const before = await mapFile();
    const preview = await previewStructuralRepair(
      scope(exporting.featureId, { kind: "remove", reference: "src/export.ts#exportAll" }),
    );
    expect(preview).toMatchObject({ ok: false, code: "last-reference", message: expect.stringContaining("retire") });
    expect(await mapFile()).toBe(before);
  });

  it("retires a Feature, keeping its id with the Feature that took its place", async () => {
    const { preview, applied } = await repairThrough(exporting.featureId, {
      kind: "retire",
      successors: [planning.featureId],
    });
    expect(preview.changes).toEqual([
      expect.objectContaining({ kind: "removed", featureId: exporting.featureId, how: "replaced", successors: ["Plan"] }),
    ]);
    expect(applied.ok).toBe(true);

    const after = await currentMap();
    expect(findFeature(after, exporting.featureId)).toBeNull();
    const retired = findRetiredFeature(after, exporting.featureId)!;
    expect(retired.retired).toEqual({ featureId: exporting.featureId, name: "Export", successors: [planning.featureId] });
    expect(retired.successors.map((f) => f.name)).toEqual(["Plan"]);
    // The successor's own evidence is as it was.
    expect(findFeature(after, planning.featureId)!.evidence).toEqual(planning.evidence);
  });

  it("retires a Feature with nothing in its place", async () => {
    const { applied } = await repairThrough(exporting.featureId, { kind: "retire", successors: [] });
    expect(applied.ok).toBe(true);
    expect(findRetiredFeature(await currentMap(), exporting.featureId)!.successors).toEqual([]);
  });

  it("refuses a successor that is not a Feature of the map, or the Feature itself", async () => {
    for (const successors of [["01JD0000000000000000000009"], [exporting.featureId]]) {
      const preview = await previewStructuralRepair(scope(exporting.featureId, { kind: "retire", successors }));
      expect(preview).toMatchObject({ ok: false, code: "invalid" });
    }
  });

  it("refuses on a map revision conflict, and writes nothing", async () => {
    const repair: StructuralRepair = { kind: "remove", reference: "src/auth.ts#login" };
    const preview = await previewStructuralRepair(scope(signIn.featureId, repair));
    if (!preview.ok) throw new Error(preview.message);
    // Another write lands between the review and the approval.
    await repairThrough(exporting.featureId, { kind: "retire", successors: [] });
    const before = await mapFile();

    const applied = await applyStructuralRepair({ ...scope(signIn.featureId, repair), seenRevision: preview.revision });
    expect(applied).toMatchObject({ ok: false, code: "revision-conflict" });
    expect(await mapFile()).toBe(before);
  });

  it("offers no repair of a Broken Reference to a Feature whose evidence does not read Broken", async () => {
    const preview = await previewStructuralRepair(scope(planning.featureId, { kind: "retire", successors: [] }));
    expect(preview).toMatchObject({ ok: false, code: "conflict" });
  });

  it("adds a Reference to a Fresh Feature, captures only it, and leaves every other capture alone", async () => {
    const others = (await currentMap()).features.filter((f) => f.featureId !== planning.featureId);

    const { preview, applied } = await repairThrough(planning.featureId, { kind: "add", reference: "src/auth.ts#logout" });

    expect(preview.changes).toEqual([
      expect.objectContaining({
        kind: "changed",
        featureId: planning.featureId,
        fields: [],
        evidence: { added: ["src/auth.ts#logout"], removed: [] },
        reverified: false,
      }),
    ]);
    expect(applied).toMatchObject({ ok: true, captured: 1 });
    const after = await currentMap();
    const grown = findFeature(after, planning.featureId)!;
    expect(grown.evidence[0]).toEqual(planning.evidence[0]);
    expect(grown.evidence[1]).toMatchObject({
      reference: { kind: "symbol", path: "src/auth.ts", symbol: "logout" },
      capture: { state: "captured" },
    });
    expect(after.features.filter((f) => f.featureId !== planning.featureId)).toEqual(others);
    expect((await verdicts())[planning.featureId]!.state).toBe("fresh");
  });

  it("adds a Reference to a Stale Feature and leaves its Stale Reference Stale", async () => {
    await writeFile(join(root, "src", "plan.ts"), PLAN.replace("3", "30"), "utf8");
    expect((await verdicts())[planning.featureId]!.state).toBe("stale");

    const { applied } = await repairThrough(planning.featureId, { kind: "add", reference: "src/auth.ts#logout" });

    expect(applied).toMatchObject({ ok: true, captured: 1 });
    const verdict = (await verdicts())[planning.featureId]!;
    expect(verdict.evidence.map((entry) => entry.status)).toEqual(["stale", "fresh"]);
    expect(verdict.state).toBe("stale");
  });

  it("adds a Reference to a Broken Feature too", async () => {
    const { applied } = await repairThrough(signIn.featureId, { kind: "add", reference: "src/plan.ts#plan" });
    expect(applied).toMatchObject({ ok: true, captured: 1 });
    expect(findFeature(await currentMap(), signIn.featureId)!.evidence).toHaveLength(3);
  });

  it("refuses to add a Reference that does not resolve, or one the Feature already cites, and writes nothing", async () => {
    const before = await mapFile();
    for (const [reference, message] of [
      ["src/auth.ts#logIn", ""],
      ["src/plan.ts#plan", "already cites src/plan.ts#plan"],
      ["#plan", "Name the Reference"],
    ] as const) {
      const preview = await previewStructuralRepair(scope(planning.featureId, { kind: "add", reference }));
      expect(preview).toMatchObject({ ok: false, code: "invalid", message: expect.stringContaining(message) });
    }
    expect(await mapFile()).toBe(before);
  });

  it("refuses to add on a map revision conflict, and writes nothing", async () => {
    const repair: StructuralRepair = { kind: "add", reference: "src/auth.ts#logout" };
    const preview = await previewStructuralRepair(scope(planning.featureId, repair));
    if (!preview.ok) throw new Error(preview.message);
    await repairThrough(exporting.featureId, { kind: "retire", successors: [] });
    const before = await mapFile();

    const applied = await applyStructuralRepair({ ...scope(planning.featureId, repair), seenRevision: preview.revision });
    expect(applied).toMatchObject({ ok: false, code: "revision-conflict" });
    expect(await mapFile()).toBe(before);
  });

  it("refuses a caller that may not write the Feature map", async () => {
    const preview = await previewStructuralRepair({
      ...scope(exporting.featureId, { kind: "retire", successors: [] }),
      authority: "unattended",
    });
    expect(preview).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("parseRepairReference", () => {
  it("reads a Reference as a reader types it", () => {
    expect(parseRepairReference(" ./src\\auth.ts#signIn ")).toEqual({ kind: "symbol", path: "src/auth.ts", symbol: "signIn" });
    expect(parseRepairReference("src/auth.ts#L3-9")).toEqual({ kind: "lines", path: "src/auth.ts", lines: [3, 9] });
    expect(parseRepairReference("src/auth.ts")).toEqual({ kind: "file", path: "src/auth.ts" });
    expect(parseRepairReference("  ")).toBeNull();
    expect(parseRepairReference("#signIn")).toBeNull();
  });
});
