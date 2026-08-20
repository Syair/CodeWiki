import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent } from "@/lib/agents";
import { runOutlinePipeline } from "./outline-run";
import { WIKI_DIR } from "./read";
import { getState, newAbortController, patchState, resetState } from "./outline-state";
import { buildRoutingMap, type PageInput } from "./routing-map";
import { buildPlanningBrief } from "./planning-brief";
import { createFakeGit } from "@/lib/git";
import { readSliceExhaustion } from "./slice-exhaustion";
import { makePlanningDecision } from "./planning-decisions";

/**
 * Fake-driven tests for the outline pipeline — the payoff of the Agent seam
 * (COD-42). Before the port this module spawned two real CLI passes and had no
 * tests; injecting a `createFakeAgent` lets us drive the survey pass, the
 * outline validation/retry loop, agent failure, and cancellation with no CLI
 * on PATH. State is keyed by `projectPath`, so each test uses its own temp dir.
 */

const SURVEY = "# Survey\nA tiny repo.";

const outlineJson = (title: string) =>
  "```json\n" +
  JSON.stringify({
    pages: [
      {
        title,
        type: "module",
        purpose: "Why this page exists.",
        topic: "Document the thing.",
        candidate_references: [],
      },
    ],
  }) +
  "\n```";

const discoveryRun = () => {
  const map = buildRoutingMap([]);
  return { kind: "discovery" as const, brief: buildPlanningBrief({ map }), map };
};

describe("runOutlinePipeline (fake agent)", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "outline-run-"));
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    newAbortController(cwd);
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("runs survey + outline and reaches review with draft pages", async () => {
    const agent = createFakeAgent({ respond: [SURVEY, outlineJson("Retry logic")] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.surveyMarkdown).toContain("A tiny repo.");
    expect(state.draftPages).toHaveLength(1);
    expect(state.draftPages[0].title).toBe("Retry logic");
    expect(state.progress).toMatchObject({
      stage: "saving",
      completed: 1,
      total: 1,
      candidateCount: 1,
      activeUnits: [],
    });
    expect(agent.calls).toHaveLength(2);

    // The survey was persisted for future regen runs (ADR-0011).
    const survey = await readFile(join(wikiDir, ".survey.md"), "utf8");
    expect(survey).toContain("A tiny repo.");
  });

  it("accepts zero Discovery proposals as a successful summary", async () => {
    const agent = createFakeAgent({
      respond: [SURVEY, "```json\n{\"pages\":[]}\n```"],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
    });
    expect(getState(cwd).phase).toBe("summary");
    expect(getState(cwd).outcome).toEqual({
      kind: "no-proposals",
      gapsConsidered: 0,
      hiddenByDecisions: 0,
    });
  });

  it("retries the outline pass on invalid JSON, then succeeds", async () => {
    const agent = createFakeAgent({
      respond: [SURVEY, "no json here at all", outlineJson("Retry logic")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.draftPages).toHaveLength(1);
    // survey + two outline attempts
    expect(agent.calls).toHaveLength(3);
  });

  it("reuses the completed Survey for Discovery Re-propose", async () => {
    patchState(cwd, { surveyMarkdown: SURVEY, surveyDone: true, phase: "review" });
    const agent = createFakeAgent({ respond: [outlineJson("Page schema")] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      reuseSurvey: true,
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.draftPages[0].title).toBe("Page schema");
    // Only the outline pass ran — no survey invocation.
    expect(agent.calls).toHaveLength(1);
  });

  it("reuses the persisted Survey after process reset when repository content is unchanged", async () => {
    const git = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: [],
    });
    const firstAgent = createFakeAgent({
      respond: [SURVEY, outlineJson("First proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: firstAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git,
    });
    expect(firstAgent.calls).toHaveLength(2);

    resetState(cwd);
    newAbortController(cwd);
    const secondAgent = createFakeAgent({ respond: [] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: secondAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git,
    });

    expect(getState(cwd)).toMatchObject({
      phase: "review",
      surveyMarkdown: SURVEY,
      surveyDone: true,
    });
    expect(getState(cwd).draftPages[0]?.title).toBe("First proposal");
    expect(secondAgent.calls).toHaveLength(0);
  });

  it("reuses fresh-wiki bootstrap proposals without rescanning an unchanged repository", async () => {
    const git = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: [],
    });
    let bootstrapCalls = 0;
    const bootstrap = async (input: Parameters<NonNullable<
      Parameters<typeof runOutlinePipeline>[0]["bootstrap"]
    >>[0]) => {
      bootstrapCalls += 1;
      await writeFile(
        join(input.wikiDir, ".clusters.json"),
        JSON.stringify({ version: 1, generatedAt: "2026-07-31T00:00:00.000Z", fileCount: 0, areas: [] }),
        "utf8",
      );
      return {
        ok: true as const,
        pages: [{
          title: "Core area",
          type: "overview" as const,
          purpose: "The core area.",
          topic: "Document the core area.",
          candidate_references: [],
        }],
        names: [],
        areas: [],
        fileCount: 0,
      };
    };
    const firstAgent = createFakeAgent({ respond: [SURVEY] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: firstAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: { kind: "bootstrap" },
      git,
      bootstrap,
    });
    expect(firstAgent.calls).toHaveLength(1);
    expect(bootstrapCalls).toBe(1);
    expect(getState(cwd).progress).toMatchObject({
      stage: "saving",
      completed: 1,
      total: 1,
      candidateCount: 1,
    });

    resetState(cwd);
    newAbortController(cwd);
    const secondAgent = createFakeAgent({ respond: [] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: secondAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: { kind: "bootstrap" },
      git,
      bootstrap,
    });

    expect(getState(cwd).phase).toBe("review");
    expect(getState(cwd).draftPages.map((page) => page.title)).toEqual(["Core area"]);
    expect(secondAgent.calls).toHaveLength(0);
    expect(bootstrapCalls).toBe(1);
  });

  it("bypasses persisted Discovery proposals for explicit Re-propose", async () => {
    const git = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: [],
    });
    const firstAgent = createFakeAgent({
      respond: [SURVEY, outlineJson("First proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: firstAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git,
    });

    newAbortController(cwd);
    const secondAgent = createFakeAgent({
      respond: [outlineJson("Alternative proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: secondAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      reuseSurvey: true,
      git,
    });

    expect(getState(cwd).draftPages[0]?.title).toBe("Alternative proposal");
    expect(secondAgent.calls).toHaveLength(1);
  });

  it("reruns Survey when HEAD changes", async () => {
    const firstAgent = createFakeAgent({
      respond: [SURVEY, outlineJson("First proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: firstAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git: createFakeGit({ headSha: "abc1234", dirtyFiles: [], files: [] }),
    });

    resetState(cwd);
    newAbortController(cwd);
    const changedSurvey = "# Survey\nThe repository changed.";
    const secondAgent = createFakeAgent({
      respond: [changedSurvey, outlineJson("Changed proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: secondAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git: createFakeGit({ headSha: "def5678", dirtyFiles: [], files: [] }),
    });

    expect(getState(cwd).surveyMarkdown).toBe(changedSurvey);
    expect(secondAgent.calls).toHaveLength(2);
  });

  it("reruns Survey when working-tree content changes under the same HEAD", async () => {
    const sourcePath = join(cwd, "src", "feature.ts");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(sourcePath, "export const version = 1;\n", "utf8");
    const firstAgent = createFakeAgent({
      respond: [SURVEY, outlineJson("First proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: firstAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git: createFakeGit({ headSha: "abc1234", dirtyFiles: [], files: ["src/feature.ts"] }),
    });

    resetState(cwd);
    newAbortController(cwd);
    await writeFile(sourcePath, "export const version = 200;\n", "utf8");
    const changedSurvey = "# Survey\nThe working tree changed.";
    const secondAgent = createFakeAgent({
      respond: [changedSurvey, outlineJson("Dirty proposal")],
    });
    await runOutlinePipeline({
      projectPath: cwd,
      agent: secondAgent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
      git: createFakeGit({
        headSha: "abc1234",
        dirtyFiles: ["src/feature.ts"],
        files: ["src/feature.ts"],
      }),
    });

    expect(getState(cwd).surveyMarkdown).toBe(changedSurvey);
    expect(secondAgent.calls).toHaveLength(2);
  });

  it("plans a coverage batch (COD-94): scouts the slices, merges, reaches review", async () => {
    patchState(cwd, { phase: "surveying" }); // startCoveragePlan pre-transitions here
    const scoutJson = JSON.stringify({
      candidates: [
        {
          title: "Login handling",
          type: "flow",
          purpose: "How login works.",
          topic: "Document login.",
          candidate_references: [],
          seed_gaps_addressed: ["src/auth/login.ts"],
        },
      ],
      handoffs: [],
    });
    // The second scout yields no candidates; merge is fully mechanical
    // (COD-108) and records that slice as exhausted.
    const agent = createFakeAgent({
      respond: (prompt) => prompt.includes("src/b.ts")
        ? "```json\n{\"candidates\":[],\"handoffs\":[]}\n```"
        : "```json\n" + scoutJson + "\n```",
    });

    const slice = (id: string, seed: string) => ({
      id,
      kind: "area" as const,
      seedGaps: [seed],
      contextFiles: [],
      edges: [],
      areaIds: [id.replace("area:", "")],
      areaTitles: [id],
      nearbyPages: [],
      priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
    });

    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: {
        kind: "batch",
        slices: [slice("area:a", "src/auth/login.ts"), slice("area:b", "src/b.ts")],
        pageBudget: 8,
        brief: buildPlanningBrief({ map: buildRoutingMap([]) }),
        map: buildRoutingMap([]),
      },
    });

    const state = getState(cwd);
    expect(state.phase, state.errorMessage).toBe("review");
    // Two scouts; the empty second result keeps merge mechanical.
    expect(agent.calls).toHaveLength(2);
    // scouts[] tracked per-slice progress to done.
    expect(state.scouts?.map((s) => s.status)).toEqual(["done", "done"]);
    expect(state.progress).toMatchObject({
      stage: "saving",
      completed: 1,
      total: 1,
      candidateCount: 1,
      activeUnits: [],
    });
    // Draft pages came from the deterministic pre-merge.
    expect(state.draftPages.map((p) => p.title)).toEqual(["Login handling"]);
    // The second scout yielded no candidate, so its current evidence is
    // persisted as an exhausted no-yield slice.
    expect((await readSliceExhaustion(wikiDir)).entries.map((entry) => entry.sliceId))
      .toContain("area:b");
    // No survey file was written.
    await expect(readFile(join(wikiDir, ".survey.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("records exhaustion when an active decision hides the only valid candidate", async () => {
    const slice = {
      id: "area:decision",
      kind: "area" as const,
      seedGaps: ["src/decision.ts"],
      contextFiles: [],
      edges: [],
      areaIds: ["decision"],
      areaTitles: ["Decision"],
      nearbyPages: [],
      priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
    };
    patchState(cwd, {
      phase: "surveying",
      planningDecisions: [
        makePlanningDecision({
          proposal: {
            title: "Decision-hidden",
            type: "module",
            evidence: {
              sourceSliceIds: [slice.id],
              targetFiles: slice.seedGaps,
              nearbyPageIds: [],
              areaIds: slice.areaIds,
              handoffs: [],
              evidenceHash: "",
              noveltyMatches: [],
            },
          },
          reason: "not-useful",
        }),
      ],
    });
    const agent = createFakeAgent({
      respond: "```json\n" + JSON.stringify({
        candidates: [{
          title: "Decision-hidden",
          type: "module",
          purpose: "A valid candidate hidden by the user's decision.",
          topic: "Document the decision-hidden module.",
          candidate_references: [],
          seed_gaps_addressed: slice.seedGaps,
        }],
        handoffs: [],
      }) + "\n```",
    });

    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      loadCurrentMap: async () => buildRoutingMap([]),
      preparedRun: {
        kind: "batch",
        slices: [slice],
        pageBudget: 8,
        brief: buildPlanningBrief({ map: buildRoutingMap([]) }),
        map: buildRoutingMap([]),
      },
    });

    const state = getState(cwd);
    expect(state.phase).toBe("summary");
    expect(state.draftPages).toEqual([]);
    expect(state.outcome).toMatchObject({
      kind: "no-proposals",
      hiddenByDecisions: 1,
    });
    expect((await readSliceExhaustion(wikiDir)).entries).toEqual([
      expect.objectContaining({ sliceId: slice.id }),
    ]);
  });
  it("deduplicates cached scout proposals against a freshly loaded complete Routing map", async () => {
    patchState(cwd, { phase: "surveying" });
    const scout = {
      candidates: [{
        title: "Auth handling",
        type: "flow",
        purpose: "How auth works.",
        topic: "Document auth.",
        candidate_references: [],
        seed_gaps_addressed: ["src/auth/login.ts"],
      }],
      handoffs: [],
    };
    // The lone candidate exactly overlaps an existing Page, so pre-merge
    // drops it in code (COD-108) — only the scout ever invokes the agent.
    const agent = createFakeAgent({
      respond: () => `\`\`\`json\n${JSON.stringify(scout)}\n\`\`\``,
    });
    const initialMap = buildRoutingMap([]);
    const existing: PageInput = {
      id: "AUTH_EXISTING",
      slug: "auth-handling",
      title: "Auth handling",
      type: "flow",
      purpose: "Already documented.",
      parent: null,
      provenance: "outline",
      referencePaths: [],
    };
    const currentMap = buildRoutingMap([existing]);

    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      loadCurrentMap: async () => currentMap,
      preparedRun: {
        kind: "batch",
        slices: [{
          id: "area:auth",
          kind: "area",
          seedGaps: ["src/auth/login.ts"],
          contextFiles: [],
          edges: [],
          areaIds: ["auth"],
          areaTitles: ["Auth"],
          nearbyPages: [],
          priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
        }],
        pageBudget: 8,
        brief: buildPlanningBrief({ map: initialMap }),
        map: initialMap,
      },
    });

    expect(getState(cwd).phase).toBe("summary");
    expect(getState(cwd).draftPages).toEqual([]);
    expect(getState(cwd).outcome?.kind).toBe("no-proposals");
    // One scout call; the overlap dedup spent no merge invocation.
    expect(agent.calls).toHaveLength(1);
  });

  it("sets an error phase when the survey agent exits non-zero", async () => {
    const agent = createFakeAgent({ respond: { stdout: "", stderr: "oops", code: 1 } });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
    });

    const state = getState(cwd);
    expect(state.phase).toBe("error");
    expect(state.errorMessage).toMatch(/exited with code 1/);
  });

  it("cancels cleanly when the controller is already aborted", async () => {
    const controller = newAbortController(cwd);
    controller.abort();
    const agent = createFakeAgent({ respond: [SURVEY, outlineJson("Retry logic")] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      preparedRun: discoveryRun(),
    });

    const state = getState(cwd);
    expect(state.phase).toBe("error");
    expect(state.errorMessage).toBe("Cancelled");
  });
});
