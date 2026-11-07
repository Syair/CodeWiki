import { readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type {
  GenerateExecutionResult,
  GenerateOptions,
  GenerateResult,
} from "@/lib/wiki/generation/generate-page";
import {
  runBatch,
  retryOnePage,
  batchConcurrency,
  type GenerateFn,
  type CategorizeFn,
  type GenerateGroupFn,
  type UpdateBacklogStatusFn,
} from "./outline-batch";
import {
  getAbortController,
  getState,
  resetState,
  patchState,
  newAbortController,
  clearOutlineStates,
  transitionPhase,
  type BatchPageState,
} from "./outline-state";
import type { PageType } from "@/lib/wiki/page/schema";
import type { CommitWikiBatch } from "@/lib/wiki/publication/batch-commit";
import type { CategorizationResult } from "@/lib/wiki/categories/categorize-run";
import type { RebalanceResult } from "@/lib/wiki/categories/category-service";
import { writePage } from "@/test/page-file";
import * as publication from "@/lib/wiki/publication/publication";
import {
  resolveAnchor,
  type PreparedPage,
  type ResolvedAnchor,
  type WrittenPage,
} from "@/lib/wiki/publication/publication";
import { preparedCreate } from "@/test/prepared-page";
import { stampingGit } from "@/test/stamping-git";
import { persistPlanningThroughput } from "./planning-throughput-service";
import { readPlanningRunHistory } from "./planning-throughput-history";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";

// Called through. A CrossLink reconciliation judges nothing against its prior,
// so only the prior it hands Publication shows that it names the Page it read
// (ADR-0059).
vi.mock("@/lib/wiki/publication/publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/publication/publication")>();
  return { ...actual, prepare: vi.fn(actual.prepare) };
});

/** Grouped generation returns a Publication-minted anchor; fakes must too. */
async function mintTestAnchor(): Promise<ResolvedAnchor> {
  const dir = await scratchDir("codewiki-anchor-");
  const minted = await resolveAnchor({
    cwd: dir,
    wikiDir: join(dir, ".codewiki"),
    git: stampingGit({ cwd: dir }).git,
    authority: "human",
    now: () => new Date("2026-07-21T10:00:00.000Z"),
  });
  await rm(dir, { recursive: true, force: true });
  if (!minted.ok) throw new Error(minted.errors.join(" "));
  return minted.anchor;
}

const PROJECT = "/tmp/outline-batch-test";

/** A Categorization run whose rollup answered `rebalance`. */
const rolledUp = (rebalance: RebalanceResult): CategorizationResult => ({
  ok: true,
  stamped: [],
  rebalance,
});
const agent = createFakeAgent({ respond: "" });

function queued(id: string, type: PageType = "flow"): BatchPageState {
  return {
    id,
    title: id,
    type,
    topic: `topic ${id}`,
    status: "queued",
    stdout: "",
    attempts: 0,
  };
}

function grouped(id: string): BatchPageState {
  return {
    ...queued(id),
    evidence: {
      sourceSliceIds: ["area:auth"],
      targetFiles: [],
      nearbyPageIds: [],
      areaIds: ["auth"],
      handoffs: [],
      evidenceHash: `evidence-${id}`,
      noveltyMatches: [],
    },
  };
}

/** Seed the store with a batch of queued pages, in the "batching" phase, with a
 *  fresh abort controller — the exact precondition runBatch documents. */
function seedBatch(pages: BatchPageState[]) {
  resetState(PROJECT);
  patchState(PROJECT, { phase: "batching", batch: pages });
  newAbortController(PROJECT);
}

function pageSource(id: string, title: string, body: string): string {
  return [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "type: flow",
    "provenance: outline",
    "generated_at_sha: abc123",
    "---",
    "",
    body,
    "",
  ].join("\n");
}

async function publishPage(
  wikiDir: string,
  slug: string,
  source: string,
): Promise<Extract<GenerateResult, { ok: true }>> {
  const written = await writePage(slug, source, { wikiDir });
  return {
    ok: true,
    slug: written.slug,
    path: written.path,
    url: `/wiki/${written.slug}`,
    attempts: 1,
  };
}

type Generated = Extract<GenerateResult, { ok: true }>;

const generated = (written: WrittenPage): Generated => ({
  ok: true,
  slug: written.slug,
  path: written.path,
  url: `/wiki/${written.slug}`,
  attempts: 1,
});

/**
 * A deferred generation of a fresh Page titled `title`, accepted by
 * Publication against `wikiDir`, for the real batch commit to land.
 */
function deferredCreate(
  wikiDir: string,
  title: string,
  body: string,
  opts: { knownPageTitles?: string[]; landed?: (written: WrittenPage) => Promise<void> } = {},
): Extract<GenerateExecutionResult, { publication: unknown }> {
  return {
    ok: true,
    attempts: 1,
    publication: async () => ({
      page: await preparedCreate({
        cwd: process.cwd(),
        wikiDir,
        title,
        body,
        knownPageTitles: opts.knownPageTitles,
      }),
      landed: async (written) => {
        await opts.landed?.(written);
        return generated(written);
      },
    }),
  };
}

/**
 * A batch commit that runs every member and reports it landed at its own
 * slug, writing nothing: for the runs whose fakes never touch disk.
 */
const landInMemory: CommitWikiBatch = async (_wikiDir, members) => {
  const results = [];
  for (const member of members) {
    try {
      const decision = await member();
      if (decision.page === null) {
        results.push({ ok: true as const, value: decision.value, changed: false });
        continue;
      }
      results.push({ ok: true as const, value: await decision.landed({ slug: "", path: "" }), changed: true });
    } catch (error) {
      results.push({ ok: false as const, error });
    }
  }
  return { ok: true, results };
};

/** A deferred generation for {@link landInMemory}, which never writes its Page. */
const inMemoryDeferred = (outcome: () => Generated): Extract<GenerateExecutionResult, { publication: unknown }> => ({
  ok: true,
  attempts: 1,
  publication: async () => ({ page: {} as PreparedPage, landed: () => outcome() }),
});

/** A generate that succeeds, deriving a slug from the topic. */
const okGenerate: GenerateFn = async (opts: GenerateOptions): Promise<GenerateResult> => {
  const slug = opts.topic.replace(/\s+/g, "-");
  return { ok: true, slug, path: `.codewiki/${slug}.mdx`, url: `/wiki/${slug}`, attempts: 1 };
};

const run = (generate: GenerateFn) =>
  runBatch({ authority: "human", projectPath: PROJECT, agent, cwd: "/repo", wikiDir: "/repo/.codewiki", generate });

describe("runBatch", () => {
  afterEach(() => clearOutlineStates(PROJECT));

  it("generates every queued page, marks them done, and lands in summary", async () => {
    seedBatch([queued("a"), queued("b"), queued("c"), queued("d")]);
    await run(okGenerate);

    const s = getState(PROJECT);
    expect(s.phase).toBe("summary");
    expect(s.batch.every((p) => p.status === "done")).toBe(true);
    expect(s.batch.find((p) => p.id === "a")?.slug).toBe("topic-a");
  });

  it("reports Category reconciliation after every Page is done", async () => {
    seedBatch([queued("root")]);
    patchState(PROJECT, { scope: { kind: "bootstrap" } });
    let releaseCategorize!: () => void;
    const categorizeStarted = new Promise<void>((resolve) => {
      releaseCategorize = resolve;
    });
    let enteredCategorize!: () => void;
    const categorizing = new Promise<void>((resolve) => {
      enteredCategorize = resolve;
    });

    const running = runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate: okGenerate,
      categorize: async (input) => {
        enteredCategorize();
        input.onChunk?.("Grouping top-level Pages…");
        await categorizeStarted;
        return rolledUp({ ok: true, status: "skipped-small", pageCount: 1 });
      },
    });

    await categorizing;
    const inProgress = getState(PROJECT);
    expect(inProgress.batch.every((page) => page.status === "done")).toBe(true);
    expect(inProgress.phase).toBe("categorizing");
    expect(inProgress.categoryStdout).toContain("Grouping top-level Pages");

    releaseCategorize();
    await running;
    expect(getState(PROJECT).phase).toBe("summary");
  });
  it("treats cancellation during Category reconciliation as a completed stop", async () => {
    seedBatch([queued("root")]);
    patchState(PROJECT, { scope: { kind: "bootstrap" } });

    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate: okGenerate,
      categorize: async () => {
        getAbortController(PROJECT)!.abort();
        throw new Error("Category Agent aborted");
      },
    });

    expect(getState(PROJECT).phase).toBe("summary");
    expect(getState(PROJECT).errorMessage).toBeUndefined();
  });

  it("commits all prepared Pages in one routing-map batch", async () => {
    seedBatch([queued("a"), queued("b"), queued("c"), queued("d")]);
    const published: string[] = [];
    const generate: GenerateFn = async (opts) =>
      inMemoryDeferred(() => {
        const slug = opts.topic.replace(/\s+/g, "-");
        published.push(slug);
        return {
          ok: true,
          slug,
          path: `.codewiki/${slug}.mdx`,
          url: `/wiki/${slug}`,
          attempts: 1,
        };
      });
    let commitCalls = 0;
    let mutationCount = 0;
    const commitBatch: CommitWikiBatch = async (dir, members, opts) => {
      commitCalls++;
      mutationCount = members.length;
      return landInMemory(dir, members, opts);
    };

    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate,
      commitBatch,
    });

    expect(commitCalls).toBe(1);
    expect(mutationCount).toBe(4);
    expect(published).toHaveLength(4);
    expect(getState(PROJECT).batch.every((page) => page.status === "done")).toBe(
      true,
    );
  });

  it("passes a page's forest parent to generate (COD-71) and omits it otherwise", async () => {
    seedBatch([{ ...queued("child"), parent: "area-1" }, queued("orphan")]);
    const seen = new Map<string, string | null | undefined>();
    const capture: GenerateFn = async (opts) => {
      seen.set(opts.topic, opts.parent);
      // provenance is left to generate's default ("outline") — the COD-71 contract.
      expect(opts.provenance).toBeUndefined();
      return okGenerate(opts);
    };
    await run(capture);

    expect(seen.get("topic child")).toBe("area-1");
    expect(seen.get("topic orphan")).toBeUndefined();
  });

  it("passes only bootstrap Area ledgers through the deferred generation seam (COD-150)", async () => {
    const areaFiles = Array.from({ length: 60 }, (_, index) => `src/community/${index}.ts`);
    seedBatch([
      { ...queued("area", "overview"), area_files: areaFiles },
      queued("ordinary", "overview"),
    ]);
    patchState(PROJECT, { scope: { kind: "bootstrap" } });
    const seen = new Map<string, readonly string[] | undefined>();
    const capture: GenerateFn = async (opts) => {
      seen.set(opts.topic, opts.areaFiles);
      return okGenerate(opts);
    };
    await run(capture);

    expect(seen.get("topic area")).toEqual(areaFiles);
    expect(seen.get("topic ordinary")).toBeUndefined();
  });

  it("categorizes an area-bootstrap batch and lands on the new Category (ADR-0032)", async () => {
    const wikiDir = await scratchDir("codewiki-batch-cat-");
    try {
      seedBatch([queued("core", "overview"), queued("ui", "overview")]);
      patchState(PROJECT, { scope: { kind: "bootstrap" } });
      let calls = 0;
      const categorize: CategorizeFn = async () => {
        calls++;
        return rolledUp({
          ok: true,
          status: "applied",
          created: [{ id: "C1", slug: "coverage-planning", title: "Coverage & planning" }],
          reused: [],
          dissolved: [],
        });
      };
      // cwd must be a real git repo so the head-sha stamp resolves; the worktree is one.
      await runBatch({ authority: "human", projectPath: PROJECT, agent, cwd: process.cwd(), wikiDir, generate: okGenerate, categorize });
      expect(calls).toBe(1);
      // The Summary "Back to wiki" CTA lands on the new Category shelf.
      expect(getState(PROJECT).doneRedirectSlug).toBe("coverage-planning");
      expect(getState(PROJECT).phase).toBe("summary");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("runs the batch's Category pass as the whole Categorization operation", async () => {
    // The first pass and the Summary retry are one recipe (COD-173): the role
    // migration stamps a legacy overview as an Area before the rollup draws
    // Categories over the top-level candidates.
    const wikiDir = await scratchDir("codewiki-batch-recipe-");
    try {
      const legacy = [
        "---",
        "id: LEGACY_AREA",
        "title: Legacy area",
        "type: overview",
        "provenance: outline",
        "generated_at_sha: abc123",
        "---",
        "",
        "Body.",
        "",
      ].join("\n");
      await writePage("legacy-area", legacy, { wikiDir });
      seedBatch([queued("a", "overview")]);
      // cwd must be a real git repo so the HEAD precondition holds; the worktree is one.
      await runBatch({ authority: "human", projectPath: PROJECT, agent, cwd: process.cwd(), wikiDir, generate: okGenerate });

      expect(await readFile(join(wikiDir, "legacy-area.mdx"), "utf8")).toMatch(/^role: area$/m);
      expect(getState(PROJECT).categoryError).toBeUndefined();
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("reports the Category pass's git precondition on the Summary", async () => {
    const cwd = await scratchDir("codewiki-batch-nogit-");
    try {
      seedBatch([queued("a", "overview")]);
      await runBatch({ authority: "human", projectPath: PROJECT, agent, cwd, wikiDir: join(cwd, ".codewiki"), generate: okGenerate });

      expect(getState(PROJECT).phase).toBe("summary");
      expect(getState(PROJECT).categoryError).toMatch(/requires a git repository with a HEAD commit/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reconciles Categories after an ordinary batch creates a root Page", async () => {
    const wikiDir = await scratchDir("codewiki-batch-rebalance-");
    try {
      seedBatch([queued("a", "overview")]);
      let calls = 0;
      const categorize: CategorizeFn = async () => {
        calls++;
        return rolledUp({ ok: true, status: "skipped-small", pageCount: 0 });
      };
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate: okGenerate,
        categorize,
      });
      expect(calls).toBe(1);
      expect(getState(PROJECT).phase).toBe("summary");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("skips Category reconciliation when every ordinary Page has an explicit parent", async () => {
    seedBatch([{ ...queued("child"), parent: "area-1" }]);
    let calls = 0;
    const categorize: CategorizeFn = async () => {
      calls++;
      return rolledUp({ ok: true, status: "skipped-small", pageCount: 0 });
    };
    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate: okGenerate,
      categorize,
    });
    expect(calls).toBe(0);
    expect(getState(PROJECT).phase).toBe("summary");
  });

  it("keeps the Summary when Categorization fails but Pages landed (ADR-0032)", async () => {
    const wikiDir = await scratchDir("codewiki-batch-rebalance-fail-");
    try {
      seedBatch([queued("root-page")]);
      const categorize: CategorizeFn = async () => rolledUp({
        ok: false,
        error: "Categorizing agent exited with code 1: API Error: 529 Overloaded",
      });
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate: okGenerate,
        categorize,
      });

      // The Page is on disk, so hiding it behind an error screen would be a lie
      // about the run. ADR-0032: an unfiled Page is un-shelved, not broken.
      const state = getState(PROJECT);
      expect(state.phase).toBe("summary");
      expect(state.errorMessage).toBeUndefined();
      expect(state.batch[0].status).toBe("done");
      expect(state.doneRedirectSlug).toBe("topic-root-page");
      expect(state.categoryError).toContain("529 Overloaded");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("fails the run when Categorization fails and nothing was published", async () => {
    const wikiDir = await scratchDir("codewiki-batch-nothing-landed-");
    try {
      seedBatch([queued("root-page")]);
      patchState(PROJECT, { scope: { kind: "bootstrap" } });
      const failGenerate: GenerateFn = async () => ({
        ok: false,
        phase: "generate",
        errors: ["boom"],
        attempts: 1,
        message: "boom",
      });
      const categorize: CategorizeFn = async () => rolledUp({
        ok: false,
        error: "category plan did not cover every Page",
      });
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate: failGenerate,
        categorize,
      });

      // Nothing landed, so there is no Summary worth showing.
      expect(getState(PROJECT).phase).toBe("error");
      expect(getState(PROJECT).errorMessage).toContain(
        "category plan did not cover every Page",
      );
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("clears a stale Category notice on a batch whose pass succeeded", async () => {
    const wikiDir = await scratchDir("codewiki-batch-cat-clear-");
    try {
      seedBatch([queued("root-page")]);
      patchState(PROJECT, { categoryError: "left over from an earlier batch" });
      const categorize: CategorizeFn = async () => rolledUp({
        ok: true,
        status: "skipped-small",
        pageCount: 1,
      });
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate: okGenerate,
        categorize,
      });

      expect(getState(PROJECT).categoryError).toBeUndefined();
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("runs exactly batchConcurrency() pages at once, never more", async () => {
    // Both halves of the claim are asserted, and neither leans on timing. An
    // earlier version had each generate sleep 5ms and asserted the observed peak
    // equalled the cap — which is a race: under load a page could finish before
    // the next one started, the peak came in at 2, and the suite went red for
    // reasons that had nothing to do with the scheduler.
    //
    // Instead, no generate may return until the pool is full. Saturation is then
    // forced rather than hoped for: if the implementation ran pages serially the
    // barrier would never resolve and this times out; if it ran more than the
    // cap, `maxActive` records it.
    seedBatch(Array.from({ length: batchConcurrency() + 2 }, (_, i) => queued(`p${i}`)));
    let active = 0;
    let maxActive = 0;
    let saturate!: () => void;
    const saturated = new Promise<void>((resolve) => {
      saturate = resolve;
    });
    const gate: GenerateFn = async (opts) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (active >= batchConcurrency()) saturate();
      await saturated;
      active--;
      return okGenerate(opts);
    };

    await run(gate);

    expect(maxActive).toBe(batchConcurrency());
    expect(getState(PROJECT).batch.every((p) => p.status === "done")).toBe(true);
  });

  it("keeps ordinary generation unchanged when the grouped pilot is disabled", async () => {
    seedBatch([grouped("a"), grouped("b")]);
    let singles = 0;
    let groups = 0;
    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      groupedGeneration: false,
      generate: async (opts) => {
        singles++;
        return okGenerate(opts);
      },
      generateGroup: (async () => {
        groups++;
        throw new Error("should not group");
      }) as GenerateGroupFn,
    });

    expect(singles).toBe(2);
    expect(groups).toBe(0);
  });

  it("uses one grouped Agent call while preserving independent Page results", async () => {
    seedBatch([grouped("a"), grouped("bad"), grouped("c")]);
    const evidence = { prompt: "original evidence", snapshots: [], requested: 1, included: 1, omitted: 0 };
    let groupCalls = 0;
    const generateGroup: GenerateGroupFn = async ({ pages }) => {
      groupCalls++;
      return {
        outputs: pages.map((page) => ({
          pageId: page.id,
          source: page.id === "bad" ? null : `source ${page.id}`,
          complete: page.id !== "bad",
          evidence,
        })),
        anchor: await mintTestAnchor(),
      };
    };
    const generate: GenerateFn = async (opts) => {
      expect(opts.initialOutput).toBeDefined();
      expect(opts.initialEvidence).toBe(evidence);
      expect(opts.parentTimingId).toBeDefined();
      if (!opts.initialOutput?.source) {
        return { ok: false, phase: "validation", errors: ["truncated"], attempts: 2 };
      }
      return okGenerate(opts);
    };

    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      groupedGeneration: true,
      generate,
      generateGroup,
    });

    const state = getState(PROJECT);
    expect(groupCalls).toBe(1);
    expect(state.batch.find((candidate) => candidate.id === "bad")?.status).toBe("failed");
    expect(state.batch.filter((candidate) => candidate.status === "done").map((candidate) => candidate.id)).toEqual(["a", "c"]);
    expect(state.throughput.groupedGenerationCalls).toBe(1);
    expect(state.throughput.groupedPages).toBe(3);
  });

  it("cancels a grouped invocation without writing siblings or leaving running rows", async () => {
    seedBatch([grouped("a"), grouped("b")]);
    const generateGroup: GenerateGroupFn = async () => {
      // Exactly what cancelOutline does: abort the run's own controller. (It
      // never swaps in a new one — that would signal a *different* run.)
      getAbortController(PROJECT)!.abort();
      throw new Error("Cancelled");
    };
    let singleCalls = 0;

    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      groupedGeneration: true,
      generate: async (opts) => {
        singleCalls++;
        return okGenerate(opts);
      },
      generateGroup,
    });

    expect(singleCalls).toBe(0);
    expect(getState(PROJECT).batch.every(
      (candidate) => candidate.status === "failed" && candidate.error === "Cancelled by user",
    )).toBe(true);
    expect(getState(PROJECT).phase).toBe("summary");
  });

  it("continues past a per-page failure and records it (partial-failure policy)", async () => {
    seedBatch([queued("a"), queued("bad"), queued("c")]);
    const generate: GenerateFn = async (opts) => {
      if (opts.topic === "topic bad") {
        return { ok: false, phase: "generate", errors: ["boom"], attempts: 2, message: "boom" };
      }
      return okGenerate(opts);
    };
    await run(generate);

    const s = getState(PROJECT);
    expect(s.phase).toBe("summary");
    expect(s.batch.find((p) => p.id === "bad")?.status).toBe("failed");
    expect(s.batch.find((p) => p.id === "bad")?.error).toBe("boom");
    expect(s.batch.filter((p) => p.status === "done").map((p) => p.id).sort()).toEqual(["a", "c"]);
  });

  it("records the retryable failure transition exactly once after generation failure", async () => {
    seedBatch([queued("bad")]);
    const moves: string[] = [];
    const updateBacklogStatus = vi.fn<UpdateBacklogStatusFn>(async (_wikiDir, _ids, transition) => {
      moves.push(transition);
      return { applied: [], refused: [] };
    });

    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate: async () => ({
        ok: false,
        phase: "generate",
        errors: ["boom"],
        attempts: 1,
      }),
      updateBacklogStatus,
    });

    // `fail` returns the entry to `approved`, not `ready`: a failure inside an
    // authorization may retry without being re-approved (ADR-0038).
    expect(moves).toEqual(["start", "fail"]);
    expect(updateBacklogStatus).toHaveBeenCalledTimes(2);
    expect(
      updateBacklogStatus.mock.calls.filter(([, , transition]) => transition === "fail"),
    ).toHaveLength(1);
    expect(getState(PROJECT).batch[0]).toMatchObject({
      status: "failed",
      error: "boom",
    });
  });

  it("unwraps a link to a Page whose generation failed, without leaving A dangling", async () => {
    const wikiDir = await scratchDir("codewiki-cod119-generation-fail-");
    try {
      seedBatch([queued("a"), queued("b")]);
      const generate: GenerateFn = async (opts) => {
        if (opts.topic === "topic b") {
          return { ok: false, phase: "generate", errors: ["agent failed"], attempts: 1 };
        }
        return deferredCreate(wikiDir, "A", '<CrossLink page="B">the failed page</CrossLink>', {
          knownPageTitles: ["B"],
        });
      };
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate,
        groupedGeneration: false,
        categorize: async () => rolledUp({ ok: true, status: "skipped-small", pageCount: 0 }),
      });

      const a = getState(PROJECT).batch.find((page) => page.id === "a");
      const b = getState(PROJECT).batch.find((page) => page.id === "b");
      expect(a?.status).toBe("done");
      expect(b?.status).toBe("failed");
      expect(a?.stdout).toContain("[crosslink reconciliation] removed 1 dangling title-only link");
      expect(await readFile(join(wikiDir, "a.mdx"), "utf8")).toContain(
        "the failed page",
      );
      expect(await readFile(join(wikiDir, "a.mdx"), "utf8")).not.toContain(
        "<CrossLink",
      );
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("reconciles a link against the Page's bytes on disk (ADR-0059)", async () => {
    const wikiDir = await scratchDir("codewiki-cod119-prior-");
    const prepare = vi.mocked(publication.prepare);
    const original = prepare.getMockImplementation()!;
    const seen: Array<{ slug: string | null | undefined; prior: string | null; onDisk: string }> = [];
    prepare.mockImplementation(async (input) => {
      if (input.intent.kind === "link-rebind") {
        seen.push({
          slug: input.slug,
          prior: input.prior,
          onDisk: readFileSync(join(wikiDir, `${input.slug}.mdx`), "utf8"),
        });
      }
      return original(input);
    });
    try {
      seedBatch([queued("a"), queued("b")]);
      const generate: GenerateFn = async (opts) => {
        if (opts.topic === "topic b") {
          return { ok: false, phase: "generate", errors: ["agent failed"], attempts: 1 };
        }
        return deferredCreate(wikiDir, "A", '<CrossLink page="B">the failed page</CrossLink>', {
          knownPageTitles: ["B"],
        });
      };
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate,
        groupedGeneration: false,
        categorize: async () => rolledUp({ ok: true, status: "skipped-small", pageCount: 0 }),
      });

      expect(seen).toHaveLength(1);
      expect(seen[0].slug).toBe("a");
      expect(seen[0].onDisk).toContain('<CrossLink page="B">');
      expect(seen[0].prior).toBe(seen[0].onDisk);
      expect(await readFile(join(wikiDir, "a.mdx"), "utf8")).not.toContain("<CrossLink");
    } finally {
      prepare.mockImplementation(original);
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("keeps links to existing and successful same-batch targets", async () => {
    const wikiDir = await scratchDir("codewiki-cod119-targets-");
    try {
      await publishPage(wikiDir, "existing", pageSource("ID_EXISTING", "Existing", "An existing page."));
      seedBatch([queued("a"), queued("b")]);
      const generate: GenerateFn = async (opts) => {
        if (opts.topic === "topic a") {
          return deferredCreate(
            wikiDir,
            "A",
            '<CrossLink page="Existing" /> <CrossLink page="B">same batch</CrossLink>',
            { knownPageTitles: ["B"] },
          );
        }
        return deferredCreate(wikiDir, "B", "B page.");
      };
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate,
        groupedGeneration: false,
        categorize: async () => rolledUp({ ok: true, status: "skipped-small", pageCount: 0 }),
      });

      const a = await readFile(join(wikiDir, "a.mdx"), "utf8");
      expect(a).toContain('<CrossLink page="Existing" />');
      expect(a).toContain('<CrossLink page="B">same batch</CrossLink>');
      expect(await readFile(join(wikiDir, "existing.mdx"), "utf8")).toContain(
        "Existing",
      );
      expect(getState(PROJECT).batch.every((page) => page.status === "done")).toBe(true);
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("unwraps a link when the target publish mutation fails", async () => {
    const wikiDir = await scratchDir("codewiki-cod119-publish-fail-");
    try {
      seedBatch([queued("a"), queued("b")]);
      const generate: GenerateFn = async (opts) => {
        if (opts.topic === "topic b") {
          return {
            ok: true,
            attempts: 1,
            publication: async () => {
              throw new Error("disk full");
            },
          };
        }
        return deferredCreate(wikiDir, "A", '<CrossLink page="B" />', { knownPageTitles: ["B"] });
      };
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate,
        groupedGeneration: false,
        categorize: async () => rolledUp({ ok: true, status: "skipped-small", pageCount: 0 }),
      });

      expect(getState(PROJECT).batch.find((page) => page.id === "a")?.status).toBe("done");
      expect(getState(PROJECT).batch.find((page) => page.id === "b")?.status).toBe("failed");
      expect(await readFile(join(wikiDir, "a.mdx"), "utf8")).not.toContain("<CrossLink");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("rolls back fresh pages when CrossLink reconciliation fails", async () => {
    const wikiDir = await scratchDir("codewiki-cod119-reconcile-fail-");
    try {
      seedBatch([queued("a")]);
      const generate: GenerateFn = async () =>
        // The Page lands, then is mangled on disk before reconciliation reads
        // it: malformed frontmatter the strict page sweep cannot read.
        deferredCreate(wikiDir, "A", "A page.", {
          landed: (written) => writeFile(written.path, "not a valid CodeWiki page", "utf8"),
        });
      await runBatch({ authority: "human",
        projectPath: PROJECT,
        agent,
        cwd: process.cwd(),
        wikiDir,
        generate,
        groupedGeneration: false,
        categorize: async () => rolledUp({ ok: true, status: "skipped-small", pageCount: 0 }),
      });

      expect(getState(PROJECT).batch[0]?.status).toBe("failed");
      expect(getState(PROJECT).batch[0]?.error).toContain("reconciliation");
      await expect(readFile(join(wikiDir, "a.mdx"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("sweeps queued pages to cancelled when the run is aborted", async () => {
    seedBatch([queued("a"), queued("b")]);
    // Abort before running: launchNext short-circuits, then the cancel sweep runs.
    getState(PROJECT); // ensure state exists
    newAbortController(PROJECT).abort();
    let called = 0;
    await run(async (o) => {
      called++;
      return okGenerate(o);
    });

    const s = getState(PROJECT);
    expect(called).toBe(0);
    expect(s.batch.every((p) => p.status === "failed" && p.error === "Cancelled by user")).toBe(true);
    expect(s.phase).toBe("summary");
  });

  it("keeps a cancelled run cancelled in history when part of the batch landed", async () => {
    // Two writers close the same run out: the lifecycle records `cancelled` the
    // moment the user cancels, then this runner drains and closes it again.
    // With a landed page, inference reads a partly-successful batch — and the
    // history dedups by runId, so the cancellation used to be replaced.
    const wikiDir = await scratchDir("outline-batch-cancel-");
    try {
      seedBatch([queued("landed"), queued("cancelled")]);
      const generate: GenerateFn = async (opts) => {
        if (opts.topic === "topic cancelled") {
          // Exactly what cancelOutlineWithThroughput does during `batching`.
          getAbortController(PROJECT)!.abort();
          await persistPlanningThroughput({
            projectPath: PROJECT,
            wikiDir,
            status: "cancelled",
            context: "test-cancel",
          });
          return { ok: false, phase: "generate", errors: ["Cancelled"], attempts: 1, message: "Cancelled" };
        }
        return okGenerate(opts);
      };

      await runBatch({ authority: "human", projectPath: PROJECT, agent, cwd: "/repo", wikiDir, generate });

      const history = await readPlanningRunHistory(wikiDir);
      expect(history).toHaveLength(1);
      expect(history[0].status).toBe("cancelled");
      // And the live summary the Summary view reads agrees.
      expect(getState(PROJECT).throughputSummary?.status).toBe("cancelled");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("publishes Pages that finished validation before batch cancellation", async () => {
    seedBatch([queued("finished"), queued("cancel")]);
    const published: string[] = [];
    const generate: GenerateFn = async (opts) => {
      if (opts.topic === "topic cancel") {
        getAbortController(PROJECT)!.abort();
        return {
          ok: false,
          phase: "cancelled",
          errors: [],
          attempts: 1,
        };
      }
      return inMemoryDeferred(() => {
        published.push("finished");
        return {
          ok: true,
          slug: "finished",
          path: ".codewiki/finished.mdx",
          url: "/wiki/finished",
          attempts: 1,
        };
      });
    };
    const commitBatch = landInMemory;

    await runBatch({ authority: "human",
      projectPath: PROJECT,
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate,
      commitBatch,
    });

    expect(published).toEqual(["finished"]);
    expect(getState(PROJECT).batch.find((page) => page.id === "finished")?.status).toBe(
      "done",
    );
    expect(getState(PROJECT).batch.find((page) => page.id === "cancel")?.status).toBe(
      "failed",
    );
  });

  it("does not finalize a replacement run after Category reconciliation drains", async () => {
    seedBatch([queued("root")]);
    patchState(PROJECT, { scope: { kind: "bootstrap" } });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const running = runBatch({
      authority: "human", projectPath: PROJECT, agent, cwd: "/repo", wikiDir: "/repo/.codewiki",
      generate: okGenerate,
      categorize: async () => {
        entered();
        await paused;
        return rolledUp({ ok: true, status: "skipped-small", pageCount: 1 });
      },
    });
    await started;
    resetState(PROJECT);
    newAbortController(PROJECT);
    transitionPhase(PROJECT, "surveying");
    const replacement = structuredClone(getState(PROJECT));
    release();
    await running;
    expect(getState(PROJECT)).toEqual(replacement);
  });

  it("drops late generation events and results even when the replacement reuses a proposal id", async () => {
    seedBatch([queued("same-id")]);
    let replacement: ReturnType<typeof getState> | undefined;
    await run(async (opts) => {
      resetState(PROJECT);
      newAbortController(PROJECT);
      patchState(PROJECT, { phase: "batching", batch: [queued("same-id")] });
      replacement = structuredClone(getState(PROJECT));
      opts.onEvent?.({ kind: "agent-stdout", data: "old output" });
      opts.onEvent?.({ kind: "validation-error", attempt: 1, errors: ["old failure"] });
      return okGenerate(opts);
    });
    expect(getState(PROJECT)).toEqual(replacement);
  });

  it("never lands its tail transition on a run that superseded it", async () => {
    seedBatch([queued("a")]);
    const generate: GenerateFn = async (opts) => {
      // The user cancels this batch and immediately starts a new plan while the
      // SIGTERMed child is still exiting: the store is reset and a new run mints
      // its own controller. "surveying → summary" is a legal edge, so an
      // unguarded tail transition here would wedge the new run permanently
      // (summary → outlining and summary → review are both illegal).
      getAbortController(PROJECT)!.abort();
      resetState(PROJECT);
      newAbortController(PROJECT);
      transitionPhase(PROJECT, "surveying");
      return okGenerate(opts);
    };

    await run(generate);

    expect(getState(PROJECT).phase).toBe("surveying");
    expect(getState(PROJECT).doneRedirectSlug).toBeUndefined();
  });

  it("picks an overview page as the done-redirect landing slug", async () => {
    seedBatch([queued("a"), queued("home", "overview"), queued("b")]);
    await run(okGenerate);
    expect(getState(PROJECT).doneRedirectSlug).toBe("topic-home");
  });
});

describe("retryOnePage", () => {
  beforeEach(() => {
    resetState(PROJECT);
    patchState(PROJECT, {
      phase: "summary",
      batch: [{ ...queued("x"), status: "failed", error: "old" }],
    });
    newAbortController(PROJECT);
  });
  afterEach(() => clearOutlineStates(PROJECT));

  it("re-runs a single failed page in place and marks it done", async () => {
    await retryOnePage({ authority: "human",
      projectPath: PROJECT,
      pageId: "x",
      agent,
      cwd: "/repo",
      wikiDir: "/repo/.codewiki",
      generate: okGenerate,
    });
    const page = getState(PROJECT).batch.find((p) => p.id === "x");
    expect(page?.status).toBe("done");
    expect(page?.error).toBeUndefined();
    // Phase stays summary — retry doesn't leave the plan surface (ADR-0011).
    expect(getState(PROJECT).phase).toBe("summary");
  });
});
