import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeMap } from "@/lib/drift/map-verdict";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { isRunInFlight } from "@/lib/runs/run-model";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";
import { applyStructuralRepair, previewStructuralRepair } from "@/lib/wiki/map-integrator/structural-repair";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { _resetPlacementMemoForTests, openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { createFakeAgent } from "@/test/agents";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import {
  approveFeatureUpdate,
  clearFeatureUpdates,
  discardFeatureUpdate,
  featureUpdateErrors,
  getFeatureUpdate,
  resolveFeatureUpdate,
  startFeatureUpdate,
  type FeatureUpdateInput,
  type FeatureUpdateSnapshot,
} from "./feature-update";

const AUTH = "export function login() { return 1; }\nexport function logout() { return 2; }\n";
const PLAN = "export function plan() { return 3; }\n";

const answer = (body: Record<string, unknown>) => "```json\n" + JSON.stringify(body) + "\n```";

const draftFeature = (key: string, name: string, path: string, symbol: string) => ({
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

describe("the Feature update", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let signIn: Feature;
  let planning: Feature;

  const mapFile = () => readFile(featureMapPath(wikiDir), "utf8");
  const feature = async (featureId: string) => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(load.status);
    return { map: load.map, feature: findFeature(load.map, featureId as never)! };
  };
  const verdicts = async () => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(load.status);
    const placement = await openEvidencePlacement({ cwd: root, wikiDir }, { git: git.git });
    return judgeMap(load.map, { cwd: root, placement });
  };

  const input = (agent: FeatureUpdateInput["agent"], featureId = signIn.featureId): FeatureUpdateInput => ({
    cwd: root,
    wikiDir,
    agent,
    authority: "human",
    featureId,
    name: "Sign in",
    git: git.git,
    sleep: async () => {},
  });

  const repairScope = () => ({
    cwd: root,
    wikiDir,
    authority: "human" as const,
    featureId: signIn.featureId,
    git: git.git,
  });

  async function run(agent: FeatureUpdateInput["agent"]): Promise<FeatureUpdateSnapshot> {
    expect(startFeatureUpdate(input(agent)).ok).toBe(true);
    for (let i = 0; i < 400; i++) {
      const snapshot = getFeatureUpdate(root);
      if (snapshot && !isRunInFlight(snapshot.phase)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the run did not settle");
  }

  const approve = (snapshot: FeatureUpdateSnapshot, seenRevision?: string) =>
    approveFeatureUpdate({
      cwd: root,
      wikiDir,
      authority: "human",
      runId: snapshot.id,
      git: git.git,
      ...(seenRevision ? { seenRevision } : {}),
    });

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    root = await scratchDir("codewiki-feature-update-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(root, "src", "auth.ts"), AUTH, "utf8");
    await writeFile(join(root, "src", "plan.ts"), PLAN, "utf8");
    git = stampingGit({ cwd: root, files: ["src/auth.ts", "src/plan.ts"], dirtyFiles: [] });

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
          draftFeature("sign-in", "Sign in", "src/auth.ts", "login"),
          draftFeature("plan", "Plan", "src/plan.ts", "plan"),
          // Shares src/auth.ts with Sign in, so the two relate.
          draftFeature("sign-out", "Sign out", "src/auth.ts", "logout"),
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!written.ok) throw new Error(written.message);
    [signIn, planning] = written.map.features;
    // The code Sign in cites changes after its capture.
    await writeFile(join(root, "src", "auth.ts"), AUTH.replace("return 1;", "return 10;"), "utf8");
  });

  afterEach(async () => {
    clearFeatureUpdates(root);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("proposes a correction from the changed evidence, records why it ran and what it cost, and writes nothing", async () => {
    const before = await mapFile();
    const agent = createFakeAgent({
      respond: answer({ outcome: "corrected", reason: "Signing in now returns ten.", userGoal: "Sign in for ten." }),
    });

    const snapshot = await run(agent);

    expect(snapshot).toMatchObject({ phase: "complete", step: "review", featureId: signIn.featureId });
    expect(snapshot.stale).toEqual([
      { reference: "src/auth.ts#login", reason: expect.stringContaining("Changed since it was captured") },
    ]);
    expect(snapshot.usage.calls).toBe(1);
    expect(snapshot.proposal).toMatchObject({ outcome: "corrected", reason: "Signing in now returns ten." });
    expect(snapshot.proposal?.change).toMatchObject({
      fields: [{ field: "User goal", before: "Goal of Sign in.", after: "Sign in for ten." }],
      reverified: true,
    });
    // The Agent saw the code as it is now, and the rules of a local update.
    expect(agent.calls[0].prompt).toContain("return 10;");
    expect(agent.calls[0].prompt).toContain("You cannot rename the Feature");
    expect(await mapFile()).toBe(before);
  });

  it("shows the Agent each related Feature with its goal and boundary, as behaviour that is not this Feature's", async () => {
    const agent = createFakeAgent({ respond: answer({ outcome: "still-true", reason: "It still signs in." }) });

    await run(agent);

    const prompt = agent.calls[0].prompt;
    expect(prompt).toContain("## Related Features");
    expect(prompt).toContain("- Sign out (shares the source file src/auth.ts)");
    expect(prompt).toContain("  - User goal: Goal of Sign out.");
    expect(prompt).toContain("  - Boundary: Boundary of Sign out.");
    expect(prompt).toContain("Behaviour a related Feature claims is never a reason to correct this Feature");
    // Plan shares nothing with Sign in.
    expect(prompt).not.toContain("- Plan (");
  });

  it("leaves the related section out for a Feature nothing relates to", async () => {
    await writeFile(join(root, "src", "plan.ts"), PLAN.replace("return 3;", "return 30;"), "utf8");
    const agent = createFakeAgent({ respond: answer({ outcome: "still-true", reason: "It still plans." }) });

    expect(startFeatureUpdate({ ...input(agent, planning.featureId), name: "Plan" }).ok).toBe(true);
    for (let i = 0; i < 400 && agent.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));

    expect(agent.calls[0].prompt).toContain("### src/plan.ts#plan");
    expect(agent.calls[0].prompt).not.toContain("Related Features");
  });

  it("reads a Reference added by structural repair with the others, and an approval makes the Feature Fresh", async () => {
    const preview = await previewStructuralRepair({ ...repairScope(), repair: { kind: "add", reference: "src/auth.ts#logout" } });
    if (!preview.ok) throw new Error(preview.message);
    const added = await applyStructuralRepair({
      ...repairScope(),
      repair: { kind: "add", reference: "src/auth.ts#logout" },
      seenRevision: preview.revision,
    });
    expect(added.ok).toBe(true);
    expect((await verdicts())[signIn.featureId]!.state).toBe("stale");
    const agent = createFakeAgent({ respond: answer({ outcome: "still-true", reason: "Both still sign in." }) });

    const snapshot = await run(agent);

    expect(agent.calls[0].prompt).toContain("### src/auth.ts#login");
    expect(agent.calls[0].prompt).toContain("### src/auth.ts#logout");
    expect((await approve(snapshot)).ok).toBe(true);
    expect((await verdicts())[signIn.featureId]!.state).toBe("fresh");
  });

  it("writes an approved correction through the Map integrator, and moves only this Feature's capture", async () => {
    const otherBefore = (await feature(planning.featureId)).feature;
    const snapshot = await run(
      createFakeAgent({ respond: answer({ outcome: "corrected", reason: "It returns ten.", userGoal: "Sign in for ten." }) }),
    );

    const written = await approve(snapshot);

    expect(written.ok).toBe(true);
    const after = await feature(signIn.featureId);
    expect(after.feature.userGoal).toBe("Sign in for ten.");
    expect(after.feature.evidence[0]!.capture).toMatchObject({ state: "captured", snapshot: { commit: git.stamp } });
    // Every other Feature is the object it was, capture and all.
    expect((await feature(planning.featureId)).feature).toEqual(otherBefore);
    const judged = await verdicts();
    expect(judged[signIn.featureId]!.state).toBe("fresh");
    expect(judged[planning.featureId]!.state).toBe("fresh");
    expect(getFeatureUpdate(root)).toBeNull();
  });

  it("captures the evidence again, and changes no text, when the Agent finds the text still true", async () => {
    const before = (await feature(signIn.featureId)).feature;
    const snapshot = await run(createFakeAgent({ respond: answer({ outcome: "still-true", reason: "Only the number moved." }) }));
    expect(snapshot.proposal?.change).toMatchObject({ fields: [], reverified: true });

    expect((await approve(snapshot)).ok).toBe(true);

    const after = (await feature(signIn.featureId)).feature;
    expect({ ...after, evidence: [] }).toEqual({ ...before, evidence: [] });
    expect((await verdicts())[signIn.featureId]!.state).toBe("fresh");
  });

  it("refuses to write a structural change, and points to the structural repair", async () => {
    const before = await mapFile();
    const snapshot = await run(
      createFakeAgent({ respond: answer({ outcome: "structural", reason: "login no longer signs anyone in." }) }),
    );
    expect(snapshot.proposal).toMatchObject({ outcome: "structural", draft: null, change: null });

    const refused = await approve(snapshot);

    expect(refused).toMatchObject({ ok: false, code: "structural" });
    expect(await mapFile()).toBe(before);
  });

  it("refuses an answer that tries to change a Reference, and asks again", async () => {
    const agent = createFakeAgent({
      respond: [
        answer({ outcome: "corrected", reason: "Moved.", evidence: [{ path: "src/other.ts" }] }),
        answer({ outcome: "still-true", reason: "Only the number moved." }),
      ],
    });

    const snapshot = await run(agent);

    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("Your previous answer was rejected");
    expect(snapshot.proposal?.outcome).toBe("still-true");
  });

  it("writes nothing when the proposal is discarded", async () => {
    const before = await mapFile();
    const snapshot = await run(createFakeAgent({ respond: answer({ outcome: "still-true", reason: "Holds." }) }));

    expect(discardFeatureUpdate(root, snapshot.id)).toBe(true);

    expect(await mapFile()).toBe(before);
    expect(await approve(snapshot)).toMatchObject({ ok: false, code: "no-proposal" });
  });

  it("refuses an approval when the map changed since the proposal", async () => {
    const snapshot = await run(createFakeAgent({ respond: answer({ outcome: "still-true", reason: "Holds." }) }));

    expect(await approve(snapshot, "another-revision")).toMatchObject({ ok: false, code: "revision-conflict" });
    expect((await verdicts())[signIn.featureId]!.state).toBe("stale");
  });

  it.each([
    ["Fresh", async () => writeFile(join(root, "src", "auth.ts"), AUTH, "utf8"), /reads Fresh/],
    ["Broken", async () => writeFile(join(root, "src", "auth.ts"), "export const nothing = 0;\n", "utf8"), /structural repair/],
  ])("does not start for a Feature that reads %s", async (_state, change, message) => {
    await change();
    const resolved = await resolveFeatureUpdate({
      cwd: root,
      wikiDir,
      authority: "human",
      featureId: signIn.featureId,
      git: git.git,
    });
    expect(resolved).toMatchObject({ ok: false, code: "conflict", message: expect.stringMatching(message) });
  });

  it("is refused to an Unattended run", async () => {
    const resolved = await resolveFeatureUpdate({
      cwd: root,
      wikiDir,
      authority: "unattended",
      featureId: signIn.featureId,
      git: git.git,
    });
    expect(resolved).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("featureUpdateErrors", () => {
  it("asks a correction for a field, and the other outcomes for none", () => {
    expect(featureUpdateErrors({ outcome: "corrected", reason: "x" })).toHaveLength(1);
    expect(featureUpdateErrors({ outcome: "still-true", reason: "x", actor: "A user" })).toEqual([
      'A "still-true" answer changes no text: leave out actor.',
    ]);
    expect(featureUpdateErrors({ outcome: "corrected", reason: "x", boundary: "New." })).toEqual([]);
  });
});
