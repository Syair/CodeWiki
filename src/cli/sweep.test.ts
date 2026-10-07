import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents";
import { systemGit } from "@/lib/git";
import type { RefreshPagesOptions, RefreshPagesResult } from "@/lib/wiki/page-refresh";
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
 * which it sends to regenerate.
 */
describe("codewiki sweep", { timeout: 30_000 }, () => {
  let scratch: HermeticScratch;
  let repo: string;
  let wikiCommit: string;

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
    // As run() does: a refusal raised as a CliError ends with its own status.
    const code = await sweepCommand(argv, io, d).catch((err: unknown) => {
      if (err instanceof CliError) return err.exitCode;
      throw err;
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
    await commit(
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
