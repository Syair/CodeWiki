import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent } from "@/lib/agents";
import { runOutlinePipeline } from "./outline-run";
import { WIKI_DIR } from "./read";
import { getState, newAbortController, patchState } from "./outline-state";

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
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.surveyMarkdown).toContain("A tiny repo.");
    expect(state.draftPages).toHaveLength(1);
    expect(state.draftPages[0].title).toBe("Retry logic");
    expect(agent.calls).toHaveLength(2);

    // The survey was persisted for future regen runs (ADR-0011).
    const survey = await readFile(join(wikiDir, ".survey.md"), "utf8");
    expect(survey).toContain("A tiny repo.");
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
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.draftPages).toHaveLength(1);
    // survey + two outline attempts
    expect(agent.calls).toHaveLength(3);
  });

  it("skips the survey when outlineOnly and reuses existing survey markdown", async () => {
    patchState(cwd, { surveyMarkdown: SURVEY, surveyDone: true, phase: "review" });
    const agent = createFakeAgent({ respond: [outlineJson("Page schema")] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      outlineOnly: true,
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.draftPages[0].title).toBe("Page schema");
    // Only the outline pass ran — no survey invocation.
    expect(agent.calls).toHaveLength(1);
  });

  it("plans from coverage targets: skips the survey, drives the coverage prompt, reaches review", async () => {
    // startCoveragePlan pre-transitions to "surveying" before firing the pipeline.
    patchState(cwd, { phase: "surveying" });
    const agent = createFakeAgent({ respond: [outlineJson("Import edges")] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      coverageTargets: [
        { path: "src/lib/wiki/code-graph/imports.ts", degree: 12, tier: "unmapped" },
        { path: "src/lib/wiki/coverage.ts", degree: 7, tier: "mapped" },
      ],
    });

    const state = getState(cwd);
    expect(state.phase).toBe("review");
    expect(state.draftPages).toHaveLength(1);
    expect(state.draftPages[0].title).toBe("Import edges");
    // Only the outline pass ran — no survey invocation.
    expect(agent.calls).toHaveLength(1);
    // The coverage prompt (not the survey-based outline prompt) drove it: it
    // names the target files and never wrote a survey file.
    expect(agent.calls[0].prompt).toContain("src/lib/wiki/code-graph/imports.ts");
    expect(agent.calls[0].prompt).toContain("Target files to cover");
    await expect(readFile(join(wikiDir, ".survey.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("plans an Area (COD-71): reuses the detail proposal and lands in review as children", async () => {
    // Seed an Area overview citing src/a.ts, plus the source file itself so the
    // intent-marker read succeeds.
    await writeFile(join(cwd, "src.ts"), "export const x = 1;\n");
    const overview = [
      "---",
      "id: area-1",
      "title: Auth area",
      "type: overview",
      "generated_at_sha: abc1234",
      "references:",
      "  - kind: file",
      "    path: src.ts",
      "---",
      "",
      "# Auth area",
      "",
    ].join("\n");
    await writeFile(join(wikiDir, "auth.mdx"), overview);

    const detailJson =
      "```json\n" +
      JSON.stringify({
        pages: [
          {
            title: "Token lifecycle",
            type: "flow",
            purpose: "How auth tokens are issued and validated.",
            topic: "Document the token lifecycle.",
            candidate_references: [{ kind: "file", path: "src.ts" }],
          },
        ],
      }) +
      "\n```";

    patchState(cwd, { phase: "surveying" }); // startAreaPlan pre-transitions here
    const agent = createFakeAgent({ respond: [detailJson] });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
      areaPlan: { overviewSlug: "auth" },
    });

    const state = getState(cwd);
    expect(state.phase, state.errorMessage).toBe("review");
    expect(state.draftPages.map((p) => p.title)).toEqual(["Token lifecycle"]);
    // No survey ran — only the detail proposal invocation.
    expect(agent.calls).toHaveLength(1);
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
    const mergeJson = JSON.stringify({
      pages: [
        {
          title: "Auth handling",
          type: "flow",
          purpose: "Merged auth pages.",
          topic: "Document auth.",
          candidate_references: [],
        },
      ],
    });
    // Scout prompts say "scouting one **planning slice**"; the merge prompt says
    // "merge step of CodeWiki" — route each call to the right canned response.
    const agent = createFakeAgent({
      respond: (prompt) =>
        "```json\n" + (prompt.includes("merge** step") || prompt.includes("merge step") ? mergeJson : scoutJson) + "\n```",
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
      planningBatch: {
        slices: [slice("area:a", "src/auth/login.ts"), slice("area:b", "src/b.ts")],
        pageBudget: 8,
      },
    });

    const state = getState(cwd);
    expect(state.phase, state.errorMessage).toBe("review");
    // Two scouts + one merge.
    expect(agent.calls).toHaveLength(3);
    // scouts[] tracked per-slice progress to done.
    expect(state.scouts?.map((s) => s.status)).toEqual(["done", "done"]);
    // Draft pages came from the merge pass.
    expect(state.draftPages.map((p) => p.title)).toEqual(["Auth handling"]);
    // No survey file was written.
    await expect(readFile(join(wikiDir, ".survey.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("sets an error phase when the survey agent exits non-zero", async () => {
    const agent = createFakeAgent({ respond: { stdout: "", stderr: "oops", code: 1 } });
    await runOutlinePipeline({
      projectPath: cwd,
      agent,
      cwd,
      wikiDir,
      existingPages: [],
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
    });

    const state = getState(cwd);
    expect(state.phase).toBe("error");
    expect(state.errorMessage).toBe("Cancelled");
  });
});
