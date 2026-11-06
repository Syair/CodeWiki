import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import { systemGit, type GitPort } from "@/lib/git";
import type { RefreshPagesOptions, RefreshPagesResult } from "@/lib/wiki/refresh/page-refresh";
import { planBetween } from "@/lib/wiki/freshness/impact-io";
import { commit, hermeticScratch, scratchGit, type HermeticScratch } from "@/test/scratch-clones";
import { CliError, EXIT, type CliIo } from "./io";
import { sweepCommand, type SweepDeps } from "./sweep";
import { SweepReportSchema } from "./sweep-schema";

function page(slug: string, sha: string, paths: string[]): string {
  return [
    "---",
    `id: 01J00000000000000000${slug.toUpperCase().padEnd(6, "X").slice(0, 6)}`,
    `title: ${slug}`,
    "type: module",
    `generated_at_sha: ${sha}`,
    "references:",
    ...paths.flatMap((path) => ["  - kind: file", `    path: ${path}`]),
    "---",
    "",
    `# ${slug}`,
    "",
  ].join("\n");
}

const fakeAgent: Agent = {
  id: "fake",
  version: null,
  model: "m",
  effort: "low",
  toolChannel: null,
  invoke: async () => ({ stdout: "", stderr: "", code: 0 }),
};

/** Deps whose Agent and refresh are scripted; git is the real one, on the scratch repo. */
function deps(refresh: (opts: RefreshPagesOptions) => Promise<RefreshPagesResult>) {
  return {
    resolveAgent: vi.fn(async () => ({ ok: true as const, agent: fakeAgent })),
    refreshPages: vi.fn(refresh),
    git: systemGit,
    onInterrupt: () => () => {},
  } satisfies SweepDeps;
}

const ANCHOR = { sha: "a".repeat(40), trunk: "main", ref: "main" };
const METRICS = {
  agentCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  elapsedMs: 0,
  avoidedFullRegenerations: 0,
  avoidedFullPageOutputTokens: 0,
  outcomes: {},
  fallbackReasons: {},
};

/**
 * Two Pages over four files, then a commit that changes two of them: `partly`
 * has one of its three citations drifted, which the verdict sends to
 * refresh; `wholly` has its only citation drifted, past the 50% threshold,
 * which it sends to regenerate. A `side` branch forks at the wiki commit and
 * changes a third file HEAD never sees, so a `--since side` that counted its
 * commit would see three changed files.
 */
describe("codewiki sweep", { timeout: 30_000 }, () => {
  let scratch: HermeticScratch;
  let repo: string;
  let wikiCommit: string;
  let sideCommit: string;
  let head: string;

  async function sweep(argv: string[], d: SweepDeps, opts: { interactive?: boolean } = {}) {
    let stdout = "";
    let stderr = "";
    const io: CliIo = {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      cwd: repo,
      env: {},
      interactive: opts.interactive ?? false,
    };
    // As run() does: a refusal raised as a CliError is printed and ends with its own status.
    const code = await sweepCommand(argv, io, d).catch((err: unknown) => {
      if (!(err instanceof CliError)) throw err;
      stderr += `codewiki sweep: ${err.message}\n`;
      return err.exitCode;
    });
    return { code, stdout, stderr };
  }

  beforeAll(async () => {
    scratch = await hermeticScratch();
    repo = join(scratch.dir, "repo");
    await scratchGit(scratch.dir, "init", "--quiet", repo);
    const files = Object.fromEntries(
      ["a", "b", "c", "d"].map((name) => [`src/${name}.ts`, `export const ${name} = 1;\n`]),
    );
    const first = (await commit(repo, files, "code", 1_700_000_000)).slice(0, 12);
    wikiCommit = await commit(
      repo,
      {
        ".codewiki/partly.mdx": page("partly", first, ["src/a.ts", "src/b.ts", "src/c.ts"]),
        ".codewiki/wholly.mdx": page("wholly", first, ["src/d.ts"]),
      },
      "wiki",
      1_700_000_100,
    );
    const trunk = (await scratchGit(repo, "symbolic-ref", "--short", "HEAD")).trim();
    await scratchGit(repo, "checkout", "--quiet", "-b", "side");
    sideCommit = await commit(repo, { "src/b.ts": "export const b = 2;\n" }, "side", 1_700_000_150);
    await scratchGit(repo, "checkout", "--quiet", trunk);
    head = await commit(
      repo,
      { "src/a.ts": "export const a = 2;\n", "src/d.ts": "export const d = 2;\n" },
      "change",
      1_700_000_200,
    );
  }, 30_000);

  afterAll(async () => {
    await scratch?.cleanup();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("selects exactly the refresh-recommended Pages and calls no Agent without --refresh", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async () => {
      throw new Error("no refresh in a dry run");
    });
    const { code, stdout } = await sweep(["--json"], d);
    expect(code).toBe(EXIT.ok);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report.mode).toBe("dry-run");
    expect(report.selection.selected.map((p) => p.slug)).toEqual(["partly"]);
    expect(report.run).toBeNull();
    expect(d.resolveAgent).not.toHaveBeenCalled();
    expect(d.refreshPages).not.toHaveBeenCalled();
  });

  it("reports what --refresh --dry-run would refresh, with no Agent and no regenerate-bound Page", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async () => {
      throw new Error("no refresh in a dry run");
    });
    const { code, stdout } = await sweep(["--refresh", "--dry-run", "--json"], d, {
      interactive: true,
    });
    expect(code).toBe(EXIT.ok);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report.selection.selected.map((p) => p.slug)).toEqual(["partly"]);
    expect(report.selection.selected.map((p) => p.slug)).not.toContain("wholly");
    expect(d.resolveAgent).not.toHaveBeenCalled();
  });

  it("names a Page the verdict will not refresh, and says what it recommends instead", async () => {
    scratch.stubForCodeUnderTest();
    const { code, stdout } = await sweep(["--pages", "wholly,ghost", "--json"], deps(async () => {
      throw new Error("unreachable");
    }));
    expect(code).toBe(EXIT.ok);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report.selection.selected).toEqual([]);
    expect(report.selection.skipped).toEqual([
      { slug: "ghost", reason: "not-found", detail: "No Page has this slug." },
      expect.objectContaining({ slug: "wholly", reason: "regenerate" }),
    ]);
  });

  it("refuses to refresh Unattended, before any sweep or Agent", async () => {
    const d = deps(async () => {
      throw new Error("unreachable");
    });
    // No TTY: a script or CI step, which runs Unattended without saying so.
    const { code, stderr } = await sweep(["--refresh"], d);
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("An Unattended run cannot refresh Pages yet");
    expect(d.refreshPages).not.toHaveBeenCalled();

    const flagged = await sweep(["--refresh", "--unattended"], d, { interactive: true });
    expect(flagged.code).toBe(EXIT.refused);
  });

  it("refreshes the selection with human authority and exits 0 when every Page was updated", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async (opts) => ({
      pages: opts.slugs.map((slug) => ({
        slug,
        result: {
          status: "updated" as const,
          slug,
          url: `/wiki/${slug}`,
          attempts: 1,
          editsApplied: 2,
          anchor: ANCHOR,
        },
      })),
      metrics: { ...METRICS, agentCalls: 1 },
      anchor: ANCHOR,
    }));
    const { code, stdout } = await sweep(["--refresh", "--json", "--agent", "fake"], d, {
      interactive: true,
    });
    expect(code).toBe(EXIT.ok);
    expect(d.refreshPages).toHaveBeenCalledWith(
      expect.objectContaining({ slugs: ["partly"], authority: "human", cwd: repo }),
    );
    expect(d.resolveAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: "fake" }));
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report.run).toMatchObject({
      anchor: ANCHOR,
      stoppedBy: null,
      pages: [{ slug: "partly", status: "updated", editsApplied: 2 }],
    });
  });

  it("stops at --max-agent-calls, cancelling what had not started, and exits 3", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async (opts) => {
      // Two calls against a cap of one: the second is refused and aborts the run.
      await opts.agent.invoke("first");
      const second = await opts.agent.invoke("second");
      expect(second.code).toBe(143);
      expect(opts.abortSignal?.aborted).toBe(true);
      return {
        pages: opts.slugs.map((slug) => ({ slug, result: { status: "cancelled" as const } })),
        metrics: { ...METRICS, agentCalls: 1 },
        anchor: ANCHOR,
      };
    });
    const { code, stdout } = await sweep(
      ["--refresh", "--json", "--max-agent-calls", "1"],
      d,
      { interactive: true },
    );
    expect(code).toBe(EXIT.partial);
    expect(SweepReportSchema.parse(JSON.parse(stdout)).run?.stoppedBy).toBe("max-agent-calls");
  });

  it("exits 2 when the run anchor was refused, so no Page was refreshed", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async (opts) => ({
      pages: opts.slugs.map((slug) => ({
        slug,
        result: { status: "invalid" as const, errors: ["HEAD is not on main."] },
      })),
      metrics: METRICS,
      anchor: null,
    }));
    const { code, stdout } = await sweep(["--refresh", "--json"], d, { interactive: true });
    expect(code).toBe(EXIT.refused);
    expect(SweepReportSchema.parse(JSON.parse(stdout)).run?.pages[0]?.status).toBe("invalid");
  });

  it("scopes the sweep to the impact plan of --since, carrying the plan in the record", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async () => {
      throw new Error("no refresh in a dry run");
    });
    const { code, stdout } = await sweep(["--since", wikiCommit, "--json"], d);
    expect(code).toBe(EXIT.ok);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    // The commit after the wiki changed a.ts and d.ts: both Pages cite one.
    expect(report.impact?.revision.before).toBe(wikiCommit);
    expect(report.impact?.since).toEqual({ revision: wikiCommit, commit: wikiCommit, ancestor: true });
    expect(report.impact?.changed.files).toBe(2);
    expect(report.impact?.selected.map((p) => p.slug).sort()).toEqual(["partly", "wholly"]);
    // The plan picks `wholly`; its verdict still sends it to regenerate.
    expect(report.selection.selected.map((p) => p.slug)).toEqual(["partly"]);
    expect(report.selection.skipped).toEqual([expect.objectContaining({ slug: "wholly", reason: "regenerate" })]);

    const again = await sweep(["--since", wikiCommit, "--json"], d);
    expect(SweepReportSchema.parse(JSON.parse(again.stdout)).impact?.planId).toBe(report.impact?.planId);

    const text = await sweep(["--since", wikiCommit], d);
    expect(text.stdout).toContain(`plan ${report.impact?.planId.slice(0, 12)}`);
    expect(text.stdout).toContain("2 Pages to refresh");
    // Why each Page was picked, and what the plan expects the run to cost.
    for (const page of report.impact?.selected ?? []) {
      expect(text.stdout).toContain(`  ${page.slug} (${page.reason}, confidence ${page.confidence})`);
    }
    const estimate = report.impact?.estimate;
    expect(text.stdout).toContain(
      `Plan estimate, before Freshness verdicts and caps: ${estimate?.agentCalls} Agent call${estimate?.agentCalls === 1 ? "" : "s"}, ~${estimate?.inputTokens} input tokens`,
    );
    // Both selections carry a stale citation, so the plan counts 2 calls; the
    // verdicts then send `wholly` to regenerate, and the text says so.
    expect(text.stdout).toContain("Plan estimate, before Freshness verdicts and caps: 2 Agent calls");
    expect(text.stdout).toContain("This sweep hands 1 Page to an Agent");
    expect(text.stdout).not.toContain("is not an ancestor of HEAD");
  });

  it("plans a diverged --since from its merge base with HEAD, and says so", async () => {
    scratch.stubForCodeUnderTest();
    const d = deps(async () => {
      throw new Error("no refresh in a dry run");
    });
    const { code, stdout } = await sweep(["--since", "side", "--json"], d);
    expect(code).toBe(EXIT.ok);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    // Only HEAD's own commit counts: side's change to b.ts is not in HEAD.
    expect(report.impact?.revision).toEqual({ before: wikiCommit, after: head });
    expect(report.impact?.since).toEqual({ revision: "side", commit: sideCommit, ancestor: false });
    expect(report.impact?.changed.files).toBe(2);

    const text = await sweep(["--since", "side"], d);
    expect(text.stdout).toContain(
      `side (${sideCommit.slice(0, 12)}) is not an ancestor of HEAD: planned from their merge base ${wikiCommit.slice(0, 12)}`,
    );
  });

  it("refuses a --since whose merge base with HEAD git cannot name", async () => {
    scratch.stubForCodeUnderTest();
    const withBases = (answer: Awaited<ReturnType<SweepDeps["git"]["mergeBases"]>>) => ({
      ...deps(async () => {
        throw new Error("unreachable");
      }),
      git: { ...systemGit, mergeBases: async () => answer },
    });
    const failed = await sweep(["--since", "side"], withBases({ ok: false, cause: "git-timed-out" }));
    expect(failed.code).toBe(EXIT.refused);
    expect(failed.stderr).toContain("git could not find where side and HEAD diverge (git-timed-out)");

    const unrelated = await sweep(["--since", "side"], withBases({ ok: true, value: [] }));
    expect(unrelated.code).toBe(EXIT.usage);
    const crissCross = await sweep(["--since", "side"], withBases({ ok: true, value: [wikiCommit, sideCommit] }));
    expect(crissCross.code).toBe(EXIT.usage);
  });

  it("refuses the sweep when the impact analysis fails, before any Agent", async () => {
    scratch.stubForCodeUnderTest();
    const d = {
      ...deps(async () => {
        throw new Error("unreachable");
      }),
      planBetween: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const { code, stdout, stderr } = await sweep(["--refresh", "--since", wikiCommit], d, { interactive: true });
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("impact analysis failed: boom");
    expect(stdout).toBe("");
    expect(d.planBetween).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: repo }),
      wikiCommit,
      head,
      undefined,
      d.git,
    );
    expect(d.resolveAgent).not.toHaveBeenCalled();
    expect(d.refreshPages).not.toHaveBeenCalled();
  });

  it("plans the impact through the sweep's own GitPort", async () => {
    scratch.stubForCodeUnderTest();
    const ranges: string[] = [];
    const git: GitPort = {
      ...systemGit,
      async changesBetween(cwd, before, after) {
        ranges.push(`${before}..${after}`);
        return systemGit.changesBetween(cwd, before, after);
      },
    };
    const d = {
      ...deps(async () => {
        throw new Error("no refresh in a dry run");
      }),
      git,
    };
    const { code } = await sweep(["--since", wikiCommit], d);
    expect(code).toBe(EXIT.ok);
    expect(ranges).toEqual([`${wikiCommit}..${head}`]);
  });

  it("shows the plan's review list, exclusions, fallback and notes, bounding long lists", async () => {
    scratch.stubForCodeUnderTest();
    const review = Array.from({ length: 23 }, (_, i) => ({
      slug: `dep-${String(i).padStart(2, "0")}`,
      id: null,
      reason: "dependency" as const,
      confidence: 2 / 3,
      evidence: [],
    }));
    const excluded = (["direct-fresh", "below-confidence", "below-confidence"] as const).map((reason, i) => ({
      slug: `out-${i}`,
      id: null,
      reason,
      confidence: 0,
      evidence: [],
    }));
    const d = {
      ...deps(async () => {
        throw new Error("no refresh in a dry run");
      }),
      // The real plan, with what this two-Page fixture cannot reach laid over it.
      planBetween: vi.fn(async (...args: Parameters<typeof planBetween>) => {
        const plan = await planBetween(...args);
        return {
          ...plan,
          review,
          excluded,
          fallback: "graph-unavailable" as const,
          estimate: { ...plan.estimate, turnedAway: 1 },
          uncertainty: ["The import graph is unavailable."],
        };
      }),
    };
    const { code, stdout } = await sweep(["--since", wikiCommit], d);
    expect(code).toBe(EXIT.ok);
    expect(d.planBetween).toHaveBeenCalledOnce();
    expect(stdout).toContain("Fell back to every Page that cites a changed file: graph-unavailable.");
    expect(stdout).toContain("Review by hand (reached only through an import):\n  dep-00 (confidence 0.67)\n");
    expect(stdout).toContain("  dep-19 (confidence 0.67)\n  … and 3 more (see --json)\n");
    expect(stdout).not.toContain("dep-20");
    expect(stdout).toContain("Excluded: 2 below-confidence, 1 direct-fresh.");
    expect(stdout).toContain("  out-0 (direct-fresh)");
    expect(stdout).toContain("1 selected Page a Refresh would turn away before any Agent call.");
    expect(stdout).toContain("Note: The import graph is unavailable.");
    // The plan still scopes the sweep: `partly` passes its verdict, `wholly` is skipped.
    expect(stdout).toContain("Would refresh 1 Page:\n  partly");
    expect(stdout).toContain("Not refreshed: wholly (regenerate:");
  });

  it("scopes to nothing when the commits since --since reach no Page", async () => {
    scratch.stubForCodeUnderTest();
    const { code, stdout } = await sweep(["--since", "HEAD", "--json"], deps(async () => {
      throw new Error("unreachable");
    }));
    expect(code).toBe(EXIT.ok);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report.impact?.changed.files).toBe(0);
    expect(report.selection.selected).toEqual([]);
  });

  it("refuses refresh-only flags without --refresh, and malformed caps, slugs and revisions", async () => {
    const d = deps(async () => {
      throw new Error("unreachable");
    });
    for (const argv of [
      ["--agent", "codex"],
      ["--max-agent-calls", "3"],
      ["--max-pages", "0"],
      ["--max-pages", "2.5"],
      ["--pages", "Not A Slug"],
      ["--since", "HEAD", "--pages", "partly"],
      ["--since", "no-such-revision"],
      ["--since", "HEAD --all"],
      ["extra"],
    ]) {
      const { code } = await sweep(argv, d);
      expect(code, argv.join(" ")).toBe(EXIT.usage);
    }
  });
});
