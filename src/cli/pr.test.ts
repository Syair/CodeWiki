import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { systemGit } from "@/lib/git";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  scratchGit,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { CliError, EXIT, type CliIo } from "./io";
import { prCommand, type GhRun, type PrDeps } from "./pr";
import { sweepRecord } from "@/test/sweep-record";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";

function page(slug: string, sha: string, body = ""): string {
  return [
    "---",
    `id: 01J00000000000000000${slug.toUpperCase().padEnd(6, "X").slice(0, 6)}`,
    `title: ${slug}`,
    "type: module",
    `generated_at_sha: ${sha}`,
    "references:",
    "  - kind: file",
    "    path: src/a.ts",
    "---",
    "",
    `# ${slug}`,
    "",
    body,
  ].join("\n");
}

/**
 * `codewiki pr` against real repositories: an in-repo wiki whose code
 * repository pushes to a bare server, and a wiki repository of its own beside
 * a code clone. gh is scripted; git is real, because what this command must
 * get right is what git stages, commits and pushes.
 */
describe("codewiki pr", { timeout: 60_000 }, () => {
  let scratch: HermeticScratch;
  let n = 0;

  function gh(result: GhRun = { kind: "ok", stdout: "https://example.test/pr/1\n" }) {
    const calls: Array<{ cwd: string; args: string[]; body: string | null }> = [];
    const run = vi.fn(async (cwd: string, args: readonly string[]) => {
      const bodyAt = args.indexOf("--body-file");
      calls.push({
        cwd,
        args: [...args],
        body: bodyAt === -1 ? null : await readFile(args[bodyAt + 1]!, "utf8"),
      });
      return result;
    });
    return { deps: { git: systemGit, gh: run } satisfies PrDeps, calls };
  }

  async function pr(cwd: string, argv: string[], deps: PrDeps) {
    let stdout = "";
    let stderr = "";
    const io: CliIo = {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      cwd,
      env: {},
      interactive: false,
    };
    const code = await prCommand(argv, io, deps).catch((err: unknown) => {
      if (err instanceof CliError) return err.exitCode;
      throw err;
    });
    return { code, stdout, stderr };
  }

  /** A code repository with a committed in-repo wiki, cloned from a bare server so it has origin/main. */
  async function inRepo(): Promise<{ repo: string; server: string; head: string }> {
    n += 1;
    const seed = join(scratch.dir, `seed-${n}`);
    await scratchGit(scratch.dir, "init", "--quiet", seed);
    const first = await commit(seed, { "src/a.ts": "export const a = 1;\n" }, "code", 1_700_000_000);
    await commit(seed, { ".codewiki/alpha.mdx": page("alpha", first.slice(0, 12)) }, "wiki", 1_700_000_100);
    const server = await bareServer(join(scratch.dir, `server-${n}.git`));
    await scratchGit(seed, "push", "--quiet", server.url, "HEAD:refs/heads/main");
    const repo = join(scratch.dir, `repo-${n}`);
    await cloneVia(server.url, repo);
    const head = (await scratchGit(repo, "rev-parse", "HEAD")).trim();
    return { repo, server: server.path, head };
  }

  async function committedFiles(repo: string, rev = "HEAD"): Promise<string[]> {
    const out = await scratchGit(repo, "show", "--name-only", "--format=", rev);
    return out.split(/\r?\n/).filter(Boolean).sort();
  }

  beforeAll(async () => {
    scratch = await hermeticScratch();
  }, 30_000);

  afterAll(async () => {
    await scratch?.cleanup();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("in-repo: commits only CodeWiki's files on a new branch, pushes it and opens the PR", async () => {
    scratch.stubForCodeUnderTest();
    const { repo, server, head } = await inRepo();
    await writeFile(join(repo, ".codewiki", "alpha.mdx"), page("alpha", head.slice(0, 12), "More."), "utf8");
    await writeFile(join(repo, ".codewiki", "beta.mdx"), page("beta", head.slice(0, 12)), "utf8");
    await writeFile(join(repo, ".codewiki", "notes.txt"), "scratch\n", "utf8");
    await mkdir(join(repo, ".codewiki", "drafts"));
    await writeFile(join(repo, ".codewiki", "drafts", "gamma.mdx"), page("gamma", head.slice(0, 12)), "utf8");
    const { deps, calls } = gh();

    const { code, stdout, stderr } = await pr(repo, [], deps);

    expect(stderr).toContain("leaving .codewiki/notes.txt unstaged");
    expect(stderr).toContain("leaving .codewiki/drafts/gamma.mdx unstaged");
    expect(code).toBe(EXIT.ok);
    const branch = `codewiki/update-${head.slice(0, 12)}`;
    expect((await scratchGit(repo, "symbolic-ref", "--short", "HEAD")).trim()).toBe(branch);
    expect(await committedFiles(repo)).toEqual([
      ".codewiki/.gitattributes",
      ".codewiki/.gitignore",
      ".codewiki/alpha.mdx",
      ".codewiki/beta.mdx",
      ".codewiki/index.json",
    ]);
    const message = await scratchGit(repo, "log", "-1", "--format=%B");
    expect(message).toContain(`Update 2 CodeWiki Pages at origin/main@${head.slice(0, 12)}`);
    expect(message).toContain(`CodeWiki-Anchor: origin/main@${head}`);
    // The left-out files are still there, untouched and uncommitted.
    expect(await scratchGit(repo, "status", "--porcelain", "--untracked-files=all")).toContain(".codewiki/notes.txt");
    expect((await scratchGit(server, "rev-parse", branch)).trim()).toBe(
      (await scratchGit(repo, "rev-parse", "HEAD")).trim(),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["--base", "main", "--head", branch]));
    expect(calls[0]!.body).toContain("`beta.mdx` (added)");
    expect(stdout).toContain("https://example.test/pr/1");
  });

  it("in-repo: commits the Feature map the Map integrator wrote", async () => {
    scratch.stubForCodeUnderTest();
    const { repo } = await inRepo();
    const written = await integrateFeatureMap({
      cwd: repo,
      wikiDir: join(repo, ".codewiki"),
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      draft: {
        appScope: "A one-file app.",
        checkedScope: ["src"],
        unknowns: [],
        featureDomains: [],
        features: [
          {
            ref: { kind: "new", key: "read-a" },
            name: "Read the value",
            userGoal: "See the value.",
            actor: "A user",
            expectedOutcome: "The value is shown.",
            boundary: "One constant.",
            nonGoals: [],
            domain: null,
            evidence: [{ kind: "file", path: "src/a.ts" }],
            pages: [],
            stateCharts: { applicability: "not-applicable", reason: "One step." },
            verify: false,
            replaces: [],
          },
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    expect(written.ok).toBe(true);
    const { deps } = gh();

    const { code } = await pr(repo, ["--no-push"], deps);

    expect(code).toBe(EXIT.ok);
    expect(await committedFiles(repo)).toContain(".codewiki/feature-map.json");
    expect(await scratchGit(repo, "show", "HEAD:.codewiki/feature-map.json")).toBe(
      await readFile(join(repo, ".codewiki", "feature-map.json"), "utf8"),
    );
  });

  it("in-repo: refuses changes outside the wiki dir and writes nothing", async () => {
    scratch.stubForCodeUnderTest();
    const { repo, head } = await inRepo();
    await writeFile(join(repo, ".codewiki", "alpha.mdx"), page("alpha", head.slice(0, 12), "More."), "utf8");
    await writeFile(join(repo, "src", "a.ts"), "export const a = 2;\n", "utf8");
    const { deps, calls } = gh();

    const { code, stderr } = await pr(repo, [], deps);

    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("changes outside .codewiki: src/a.ts");
    expect(existsSync(join(repo, ".codewiki", ".gitignore"))).toBe(false);
    expect((await scratchGit(repo, "symbolic-ref", "--short", "HEAD")).trim()).toBe("main");
    expect(calls).toHaveLength(0);
  });

  it("in-repo: refuses a HEAD that is not the trunk's tip", async () => {
    scratch.stubForCodeUnderTest();
    const { repo } = await inRepo();
    await scratchGit(repo, "switch", "--quiet", "-c", "feature");
    await commit(repo, { "src/b.ts": "export const b = 1;\n" }, "feature work", 1_700_000_300);
    await writeFile(join(repo, ".codewiki", "alpha.mdx"), page("alpha", "abc", "More."), "utf8");

    const { code, stderr } = await pr(repo, [], gh().deps);

    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("is not the tip of main");
  });

  it("refuses a file staged by hand that CodeWiki would not commit", async () => {
    scratch.stubForCodeUnderTest();
    const { repo, head } = await inRepo();
    await writeFile(join(repo, ".codewiki", "alpha.mdx"), page("alpha", head.slice(0, 12), "More."), "utf8");
    await writeFile(join(repo, ".codewiki", "notes.txt"), "scratch\n", "utf8");
    await scratchGit(repo, "add", ".codewiki/notes.txt");

    const { code, stderr } = await pr(repo, [], gh().deps);

    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain(".codewiki/notes.txt is already staged");
  });

  it("--dry-run lists what it would commit and changes nothing", async () => {
    scratch.stubForCodeUnderTest();
    const { repo, head } = await inRepo();
    await writeFile(join(repo, ".codewiki", "alpha.mdx"), page("alpha", head.slice(0, 12), "More."), "utf8");
    const { deps, calls } = gh();

    const { code, stdout } = await pr(repo, ["--dry-run"], deps);

    expect(code).toBe(EXIT.ok);
    expect(stdout).toContain(`Would commit 4 files`);
    expect(stdout).toContain("M .codewiki/alpha.mdx\n");
    expect(stdout).toContain("?? .codewiki/index.json (CodeWiki writes it first)");
    expect(stdout).toContain("?? .codewiki/.gitignore (CodeWiki writes it first)");
    expect(existsSync(join(repo, ".codewiki", ".gitignore"))).toBe(false);
    expect((await scratchGit(repo, "symbolic-ref", "--short", "HEAD")).trim()).toBe("main");
    expect(existsSync(join(repo, ".codewiki", "index.json"))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  /** A code repository and, beside it, a wiki repository of its own holding one Page. */
  async function wikiRepository(): Promise<{ code: string; wiki: string; codeHead: string }> {
    n += 1;
    const code = join(scratch.dir, `code-${n}`);
    await scratchGit(scratch.dir, "init", "--quiet", code);
    const codeHead = await commit(code, { "src/a.ts": "export const a = 1;\n" }, "code", 1_700_000_000);
    const wiki = join(scratch.dir, `wiki-${n}`);
    await scratchGit(scratch.dir, "init", "--quiet", wiki);
    await commit(wiki, { "alpha.mdx": page("alpha", codeHead.slice(0, 12)) }, "wiki", 1_700_000_100);
    return { code, wiki, codeHead };
  }

  it("says so, and commits nothing, when the wiki dir is unchanged", async () => {
    scratch.stubForCodeUnderTest();
    const { code, wiki } = await wikiRepository();
    // The first run commits the hygiene files and the Routing map; merge it.
    expect((await pr(code, ["--wiki", wiki, "--no-push"], gh().deps)).code).toBe(EXIT.ok);
    await scratchGit(wiki, "switch", "--quiet", "main");
    await scratchGit(wiki, "merge", "--quiet", "--ff-only", "-");
    const before = (await scratchGit(wiki, "rev-parse", "HEAD")).trim();

    const { code: exit, stdout } = await pr(code, ["--wiki", wiki, "--no-push"], gh().deps);

    expect(exit).toBe(EXIT.ok);
    expect(stdout).toContain("Nothing to commit");
    expect((await scratchGit(wiki, "symbolic-ref", "--short", "HEAD")).trim()).toBe("main");
    expect((await scratchGit(wiki, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("wiki repository: commits in the wiki's own repository, anchored to the code clone, and prints the rest with --no-push", async () => {
    scratch.stubForCodeUnderTest();
    const { code, wiki, codeHead } = await wikiRepository();
    await writeFile(join(wiki, "alpha.mdx"), page("alpha", codeHead.slice(0, 12), "More."), "utf8");
    await writeFile(join(wiki, "README.md"), "not a Page\n", "utf8");
    const { deps, calls } = gh();

    const result = await pr(code, ["--wiki", wiki, "--no-push", "--topic", "fix-alpha"], deps);

    expect(result.code).toBe(EXIT.ok);
    const branch = `codewiki/fix-alpha-${codeHead.slice(0, 12)}`;
    expect((await scratchGit(wiki, "symbolic-ref", "--short", "HEAD")).trim()).toBe(branch);
    expect(await committedFiles(wiki)).toEqual([".gitattributes", ".gitignore", "alpha.mdx", "index.json"]);
    expect(await scratchGit(wiki, "log", "-1", "--format=%B")).toContain(`CodeWiki-Anchor: main@${codeHead}`);
    expect(result.stderr).toContain("leaving README.md unstaged");
    // The code repository is not touched.
    expect((await scratchGit(code, "symbolic-ref", "--short", "HEAD")).trim()).toBe("main");
    expect(await scratchGit(code, "status", "--porcelain")).toBe("");
    expect(result.stdout).toContain(`push -u <remote> ${branch}`);
    expect(result.stdout).toContain("gh pr create --base main");
    expect(calls).toHaveLength(0);
  });

  it("wiki repository: refuses to stack on a codewiki/* branch", async () => {
    scratch.stubForCodeUnderTest();
    const { code, wiki, codeHead } = await wikiRepository();
    await scratchGit(wiki, "switch", "--quiet", "-c", "codewiki/earlier-abc");
    await writeFile(join(wiki, "alpha.mdx"), page("alpha", codeHead.slice(0, 12), "More."), "utf8");

    const result = await pr(code, ["--wiki", wiki], gh().deps);

    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain("already on codewiki/earlier-abc");
  });

  it("--from a sweep record: anchors to its Run anchor and describes its outcomes", async () => {
    scratch.stubForCodeUnderTest();
    const { repo, head } = await inRepo();
    await writeFile(join(repo, ".codewiki", "alpha.mdx"), page("alpha", head.slice(0, 12), "More."), "utf8");
    const record = join(scratch.dir, `sweep-${n}.json`);
    await writeFile(record, JSON.stringify(sweepRecord(head)), "utf8");
    const { deps, calls } = gh();

    const { code } = await pr(repo, ["--from", record], deps);

    expect(code).toBe(EXIT.ok);
    expect((await scratchGit(repo, "symbolic-ref", "--short", "HEAD")).trim()).toBe(
      `codewiki/refresh-${head.slice(0, 12)}`,
    );
    const message = await scratchGit(repo, "log", "-1", "--format=%B");
    expect(message).toContain(`Refresh 1 CodeWiki Page at origin/main@${head.slice(0, 12)}`);
    expect(message).toContain(`CodeWiki-Anchor: origin/main@${head}`);
    expect(calls[0]!.body).toContain("## CodeWiki sweep");
    expect(calls[0]!.body).toContain("| `alpha` | updated | 1 |");
  });
});
