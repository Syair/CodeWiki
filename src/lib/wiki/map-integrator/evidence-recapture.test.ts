import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { MapEvidence } from "@/lib/wiki/feature-map/schema";
import { _resetPlacementMemoForTests } from "@/lib/wiki/placement/evidence-placement";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { commit, hermeticScratch, scratchGit, type HermeticScratch } from "@/test/scratch-clones";
import { applyEvidenceRecapture, previewEvidenceRecapture } from "./evidence-recapture";
import { integrateFeatureMap } from "./integrate";

const AUTH = "export function login() { return 1; }\n";
const PLAN = "export function plan() { return 3; }\n";

const feature = (key: string, name: string, path: string, symbol: string) => ({
  ref: { kind: "new" as const, key },
  name,
  userGoal: `Goal of ${name}.`,
  actor: "A visitor",
  expectedOutcome: `Outcome of ${name}.`,
  boundary: `Boundary of ${name}.`,
  nonGoals: [],
  domain: null,
  evidence: [{ kind: "symbol" as const, path, symbol }],
  pages: [],
  stateCharts: { applicability: "not-applicable" as const, reason: "One step." },
  verify: true,
  replaces: [],
});

describe("capturing Map evidence again on the Trunk", () => {
  let scratch: HermeticScratch;
  let repo: string;
  let wikiDir: string;
  /** The branch commit the map was captured at: in main's history only through the merge. */
  let branchCommit: string;
  let merge: string;

  const scope = () => ({ cwd: repo, wikiDir, authority: "human" as const });
  const commits = async () => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(load.status);
    return Object.fromEntries(
      load.map.features.map((f) => [f.name, f.evidence.map((e: MapEvidence) => e.capture.state === "captured" && e.capture.snapshot.commit)]),
    );
  };

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    scratch = await hermeticScratch();
    scratch.stubForCodeUnderTest();
    repo = join(scratch.dir, "repo");
    wikiDir = join(repo, ".codewiki");
    await mkdir(repo);
    await scratchGit(repo, "init", "--quiet");
    await commit(repo, { "src/auth.ts": AUTH, "src/plan.ts": PLAN, ".gitignore": ".codewiki/\n" }, "base", 1_700_000_000);

    // The Features are mapped on a branch, then the branch is merged with a merge commit.
    await scratchGit(repo, "switch", "--quiet", "-c", "feature");
    branchCommit = await commit(repo, { "src/other.ts": "export const x = 1;\n" }, "branch work", 1_700_000_100);
    await mkdir(wikiDir, { recursive: true });
    const written = await integrateFeatureMap({
      cwd: repo,
      wikiDir,
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      draft: {
        appScope: "A small app.",
        checkedScope: [],
        unknowns: [],
        featureDomains: [],
        features: [feature("sign-in", "Sign in", "src/auth.ts", "login"), feature("plan", "Plan", "src/plan.ts", "plan")],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!written.ok) throw new Error(written.message);
    await scratchGit(repo, "switch", "--quiet", "main");
    await commit(repo, { "src/main-only.ts": "export const y = 2;\n" }, "main work", 1_700_000_200);
    await scratchGit(repo, "merge", "--quiet", "--no-ff", "-m", "merge feature", "feature");
    merge = (await scratchGit(repo, "rev-parse", "HEAD")).trim();
    _resetPlacementMemoForTests();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await scratch.cleanup();
  });

  it("captures again at the Trunk's HEAD every Feature whose capture names a commit off the first-parent line", async () => {
    expect(await commits()).toEqual({ "Sign in": [branchCommit.slice(0, 12)], Plan: [branchCommit.slice(0, 12)] });

    const plan = await previewEvidenceRecapture(scope());
    expect(plan).toMatchObject({
      ok: true,
      head: merge.slice(0, 12),
      features: [
        { name: "Sign in", state: "recapture", offTrunk: ["src/auth.ts#login"] },
        { name: "Plan", state: "recapture", offTrunk: ["src/plan.ts#plan"] },
      ],
    });
    if (!plan.ok) throw new Error(plan.message);

    const applied = await applyEvidenceRecapture({ ...scope(), seenRevision: plan.revision });
    expect(applied).toMatchObject({ ok: true, reported: [] });
    expect(await commits()).toEqual({ "Sign in": [merge.slice(0, 12)], Plan: [merge.slice(0, 12)] });

    // Every capture is on the line now: there is nothing left to capture again.
    _resetPlacementMemoForTests();
    expect(await previewEvidenceRecapture(scope())).toMatchObject({ ok: true, features: [] });
  });

  it("reports a Feature whose content changed since, and leaves its capture as it was", async () => {
    await commit(repo, { "src/plan.ts": "export function plan() { return 30; }\n" }, "plan changes", 1_700_000_300);
    _resetPlacementMemoForTests();
    const before = await readFile(featureMapPath(wikiDir), "utf8");

    const plan = await previewEvidenceRecapture(scope());
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.features).toMatchObject([
      { name: "Sign in", state: "recapture" },
      { name: "Plan", state: "needs-judgement", reasons: ["src/plan.ts#plan changed since it was captured."] },
    ]);

    const applied = await applyEvidenceRecapture({ ...scope(), seenRevision: plan.revision });
    expect(applied).toMatchObject({ ok: true, reported: [{ name: "Plan" }] });
    const after = await commits();
    expect(after.Plan).toEqual([branchCommit.slice(0, 12)]);
    expect(after["Sign in"]).not.toEqual([branchCommit.slice(0, 12)]);
    expect(await readFile(featureMapPath(wikiDir), "utf8")).not.toBe(before);
  });

  // Reads real Git history across two branches and exercises both recapture refusals.
  it("refuses from a HEAD off the first-parent line, and when the map changed after the review", async () => {
    const plan = await previewEvidenceRecapture(scope());
    if (!plan.ok) throw new Error(plan.message);
    expect(await applyEvidenceRecapture({ ...scope(), seenRevision: "another revision" })).toMatchObject({
      ok: false,
      code: "revision-conflict",
    });

    await scratchGit(repo, "switch", "--quiet", "feature");
    _resetPlacementMemoForTests();
    expect(await previewEvidenceRecapture(scope())).toMatchObject({ ok: false, code: "head-off-trunk" });
  }, 15_000);

  it("is refused to an Unattended caller", async () => {
    expect(await previewEvidenceRecapture({ ...scope(), authority: "unattended" })).toMatchObject({
      ok: false,
      code: "forbidden",
    });
  });
});
