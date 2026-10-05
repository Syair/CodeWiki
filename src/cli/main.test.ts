import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { commit, hermeticScratch, scratchGit, type HermeticScratch } from "@/test/scratch-clones";
import { EXIT, type CliIo } from "./io";
import { RESERVED_COMMANDS, run } from "./main";
import { StatusReportSchema } from "./status-schema";

/** Run one command line the way the bundle does, capturing what it printed. */
async function cli(argv: string[], cwd: string, env: CliIo["env"] = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    cwd,
    env,
    interactive: false,
  });
  return { code, stdout, stderr };
}

function page(sha: string): string {
  return [
    "---",
    "id: 01J0000000000000000000ALPHA",
    "title: Alpha",
    "type: module",
    `generated_at_sha: ${sha}`,
    "references:",
    "  - kind: file",
    "    path: src/alpha.ts",
    "---",
    "",
    "# Alpha",
    "",
    "Alpha exports one constant.",
    "",
  ].join("\n");
}

/**
 * A real repository, because `status` is the drift dashboard's whole
 * pipeline (sweep, placement, Lag, verdicts) and every stage asks git. One
 * Page cites one file, which a later commit changes: one Stale Page, one
 * commit of Lag, on a local `main` with no remote.
 */
describe("codewiki status and index", { timeout: 30_000 }, () => {
  let scratch: HermeticScratch;
  let repo: string;
  const wiki = () => join(repo, ".codewiki");

  beforeAll(async () => {
    scratch = await hermeticScratch();
    repo = join(scratch.dir, "repo");
    await scratchGit(scratch.dir, "init", "--quiet", repo);
    const first = await commit(repo, { "src/alpha.ts": "export const alpha = 1;\n" }, "code", 1_700_000_000);
    await commit(repo, { ".codewiki/alpha.mdx": page(first.slice(0, 12)) }, "wiki", 1_700_000_100);
    await commit(repo, { "src/alpha.ts": "export const alpha = 2;\n" }, "change", 1_700_000_200);
  }, 30_000);

  afterAll(async () => {
    await scratch?.cleanup();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prints a report that validates against its schema and counts the wiki as the dashboard does", async () => {
    scratch.stubForCodeUnderTest();
    const { code, stdout, stderr } = await cli(["status", "--json"], repo);
    expect(stderr).toBe("");
    expect(code).toBe(EXIT.ok);

    const report = StatusReportSchema.parse(JSON.parse(stdout));
    expect(report.target).toEqual({ source: repo, wiki: wiki() });
    expect(report.basis).toMatchObject({
      trunk: "main",
      shape: "in-repo",
      tracking: null,
      comparison: null,
      lastFetchAt: null,
      shallow: false,
      codeRoot: { state: "n/a", value: null },
    });
    expect(report.basis.trunkBasis?.label).toMatch(/^main@[0-9a-f]{12}$/);
    expect(report.summary.citingPages).toBe(1);
    expect(report.pages).toHaveLength(1);
    expect(report.pages[0]).toMatchObject({
      slug: "alpha",
      drift: "stale",
      lag: { kind: "known", commits: 1 },
      remedy: null,
    });
  });

  it("prints the same reading for a terminal", async () => {
    scratch.stubForCodeUnderTest();
    const { code, stdout } = await cli(["status"], repo);
    expect(code).toBe(EXIT.ok);
    expect(stdout).toContain("Lag counted at main@");
    expect(stdout).toContain("of 1 citing Pages");
  });

  it("takes the target from --source, relative to the shell's cwd, over the variable", async () => {
    scratch.stubForCodeUnderTest();
    const { code, stdout } = await cli(["status", "--json", "--source", "repo"], scratch.dir, {
      CODEWIKI_TARGET: join(scratch.dir, "elsewhere"),
    });
    expect(code).toBe(EXIT.ok);
    expect(StatusReportSchema.parse(JSON.parse(stdout)).target.source).toBe(repo);
  });

  it("names the flag that pointed at a directory with no wiki, as a configuration error", async () => {
    const { code, stderr } = await cli(["status", "--wiki", "missing"], repo);
    expect(code).toBe(EXIT.config);
    expect(stderr).toContain("(from --wiki)");
    expect(stderr).toContain("(from the current directory)");
  });

  it("checks the Routing map without writing it, and rebuilds it only on request", async () => {
    scratch.stubForCodeUnderTest();
    const missing = await cli(["index", "--check"], repo);
    expect(missing.code).toBe(EXIT.failure);
    expect(missing.stderr).toContain("index.json is missing");

    const rebuilt = await cli(["index", "rebuild"], repo);
    expect(rebuilt).toMatchObject({ code: EXIT.ok, stdout: "index.json rebuilt (1 Page).\n" });
    expect(await cli(["index", "--check"], repo)).toMatchObject({ code: EXIT.ok });
    expect((await cli(["index", "rebuild"], repo)).stdout).toBe(
      "index.json was already current (1 Page).\n",
    );

    // A hand edit is the failure the Integrity check will reuse (ADR-0064).
    const path = join(wiki(), "index.json");
    const committed = await readFile(path, "utf8");
    await writeFile(path, committed.replace('"title": "Alpha"', '"title": "Edited"'), "utf8");
    const edited = await cli(["index", "--check"], repo);
    expect(edited.code).toBe(EXIT.failure);
    expect(edited.stderr).toContain("not the map its 1 Page build");
    expect(await readFile(path, "utf8")).not.toBe(committed);

    // Line endings alone are no difference.
    await writeFile(path, committed.replace(/\n/g, "\r\n"), "utf8");
    expect((await cli(["index", "--check"], repo)).code).toBe(EXIT.ok);
  });

  it("refuses an index line that names no action", async () => {
    expect((await cli(["index"], repo)).code).toBe(EXIT.usage);
    expect((await cli(["index", "rebuild", "--check"], repo)).code).toBe(EXIT.usage);
  });
});

describe("codewiki <command>", () => {
  it("lists the shipped commands in its help", async () => {
    const { code, stdout } = await cli(["--help"], ".");
    expect(code).toBe(EXIT.ok);
    expect(stdout).toContain("status");
    expect(stdout).toContain("index");
    expect(stdout).not.toContain("check-writes");
  });

  it("refuses a reserved command that has not shipped, rather than running anything", async () => {
    const { code, stderr } = await cli(["check-writes", "--json"], ".");
    expect(code).toBe(EXIT.usage);
    expect(stderr).toContain("check-writes is reserved");
  });

  it("refuses an unknown command and an unknown flag as usage errors", async () => {
    expect((await cli(["stats"], ".")).code).toBe(EXIT.usage);
    const flag = await cli(["status", "--jsn"], ".");
    expect(flag.code).toBe(EXIT.usage);
    expect(flag.stderr).toContain("unknown flag --jsn");
  });

  it("reserves every name ADR-0059 lists, in its order", () => {
    expect(Object.keys(RESERVED_COMMANDS)).toEqual([
      "status",
      "sweep",
      "index",
      "check-writes",
      "attestations",
      "pr-body",
      "pr",
      "revalidate",
      "acknowledge",
      "normalize",
      "serve",
    ]);
  });
});
