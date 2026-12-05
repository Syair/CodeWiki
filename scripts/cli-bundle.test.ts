/**
 * Smoke test for the headless CLI as users run it: `bin/codewiki.mjs
 * <command>` loading the esbuild bundle at dist/cli/cli.mjs (P6).
 *
 * src/cli/main.test.ts drives the commands from source. That proves nothing
 * about the artifact, which is where the MCP bundle's packaging regressions
 * lived (scripts/mcp-bundle.test.ts): a bundle never emitted, a tree-sitter
 * runtime the probe could not find, a zod schema esbuild tree-shook away.
 * `status --json` exercises all three, since it validates its output against
 * a zod schema here and sweeps a real Page through the grammar probe.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StatusReportSchema } from "@/cli/status-schema";
import { SweepReportSchema } from "@/cli/sweep-schema";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BUILD_TIMEOUT_MS = 180_000;

let dir: string;
/**
 * A package root of its own: the shipped bin files and a dist/ holding only
 * the CLI bundle and its vendored runtime. The repository's dist/ is never
 * touched, because scripts/mcp-bundle.test.ts rebuilds and serves from it in
 * a parallel worker.
 */
let pkg: string;
const bin = () => join(pkg, "bin", "codewiki.mjs");

/** Git with no user or system config, so a contributor's settings cannot reach the fixture. */
function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"),
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
}

function codewiki(args: string[], cwd: string, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [bin(), ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the packaged codewiki CLI", () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-cli-bundle-")));
    pkg = join(dir, "pkg");
    await mkdir(join(pkg, "bin"), { recursive: true });
    for (const name of await readdir(join(root, "bin"))) {
      if (name.endsWith(".mjs")) await copyFile(join(root, "bin", name), join(pkg, "bin", name));
    }
    // The bins read the Node floor from the manifest npm ships beside them.
    await copyFile(join(root, "package.json"), join(pkg, "package.json"));
    execFileSync(
      process.execPath,
      [join(root, "scripts", "build-cli.mjs"), "--dist", join(pkg, "dist")],
      { cwd: root, stdio: "pipe" },
    );
  }, BUILD_TIMEOUT_MS);

  beforeAll(async () => {
    await writeFile(join(dir, "empty.gitconfig"), "", "utf8");
    const repo = join(dir, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, ".codewiki"), { recursive: true });
    git(dir, "init", "--quiet", "--initial-branch=main", repo);
    await writeFile(join(repo, "src", "alpha.ts"), "export function alpha() {\n  return 1;\n}\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--no-verify", "-m", "code");
    await writeFile(
      join(repo, ".codewiki", "alpha.mdx"),
      [
        "---",
        "id: ALPHA",
        "title: Alpha",
        "type: module",
        "generated_at_sha: HEAD_SHA",
        "references:",
        "  - kind: symbol",
        "    path: src/alpha.ts",
        "    symbol: alpha",
        "---",
        "",
        "# Alpha",
        "",
      ].join("\n"),
      "utf8",
    );
    const head = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const pagePath = join(repo, ".codewiki", "alpha.mdx");
    await writeFile(pagePath, (await readFile(pagePath, "utf8")).replace("HEAD_SHA", head), "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--no-verify", "-m", "wiki");
    // The cited symbol goes away. Only the parser can say so: git sees a
    // changed file, and Broken needs the grammar to find no `alpha` in it.
    await writeFile(join(repo, "src", "alpha.ts"), "export function beta() {\n  return 2;\n}\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--no-verify", "-m", "rename");
    // A directory named like a reserved command, for the collision cases.
    await mkdir(join(dir, "status"));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("emits the bundle with the tree-sitter runtime beside it", () => {
    expect(existsSync(join(pkg, "dist", "cli", "cli.mjs"))).toBe(true);
    expect(existsSync(join(pkg, "dist", "node_modules", "web-tree-sitter"))).toBe(true);
  });

  it("runs status --json through the bundle, resolving a symbol with the vendored grammar", () => {
    const { status, stdout, stderr } = codewiki(["status", "--json", "--source", "repo"], dir);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const report = StatusReportSchema.parse(JSON.parse(stdout));
    expect(report.pages).toEqual([expect.objectContaining({ slug: "alpha", drift: "broken" })]);
    expect(report.basis.shape).toBe("in-repo");
  });

  it("runs a sweep dry run through the bundle, which selects nothing for a Broken Page", () => {
    const { status, stdout, stderr } = codewiki(["sweep", "--json", "--source", "repo"], dir);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report).toMatchObject({ mode: "dry-run", run: null, authority: "unattended" });
    expect(report.selection.selected).toEqual([]);
  });

  it("runs a pr dry run through the bundle, which would add the Routing map and hygiene files", () => {
    const { status, stdout, stderr } = codewiki(["pr", "--dry-run", "--source", "repo"], dir);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(stdout).toContain("Would commit 3 files");
    expect(stdout).toContain("?? .codewiki/index.json (CodeWiki writes it first)");
  });

  it("refuses a bare reserved name that is also a directory, naming both ways out", () => {
    const { status, stderr } = codewiki(["status"], dir);
    expect(status).toBe(1);
    expect(stderr).toContain("codewiki status --source .");
    expect(stderr).toContain("codewiki serve status");
  });

  it("runs the command when the line is not one the launcher could take", () => {
    // --source makes the line the command's, so the `status` directory beside
    // it no longer makes it ambiguous.
    const { status, stdout } = codewiki(["status", "--source", "repo"], dir);
    expect(status).toBe(0);
    expect(stdout).toContain("CodeWiki status");
  });

  it("adds an External to a Workspace map through the bundle, marked unverified, and shows it", async () => {
    // A save location reached by its path; the home dir, where its lock lives, is the scratch dir's.
    const saved = join(dir, "saved");
    await mkdir(saved, { recursive: true });
    await writeFile(
      join(saved, "workspace.json"),
      JSON.stringify({ version: 1, id: "ws1", name: "Shop", members: [], createdAt: "2026-12-04T00:00:00.000Z" }),
    );
    const env = { HOME: join(dir, "home"), USERPROFILE: join(dir, "home"), CODEWIKI_WORKSPACE_DIR: saved };
    const added = codewiki(["workspace-map", "external", "add", "sqs:orders", "--kind", "queue", "--name", "Orders", "--source", "repo"], dir, env);
    expect(added.stderr).toBe("");
    expect(added.status).toBe(0);
    const shown = codewiki(["workspace-map", "show", "--json", "--source", "repo"], dir, env);
    expect(shown.status).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ status: "ok", externals: [{ key: "sqs:orders", unverified: true }] });
    // Once a person approved it (the app drops the mark), the CLI will not remove it.
    const file = join(saved, "workspace-map.json");
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace(/,\n\s*"unverified": true/, ""));
    const refused = codewiki(["workspace-map", "external", "remove", "sqs:orders", "--source", "repo"], dir, env);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("a person removes it, in the app");
    const unset = codewiki(["workspace-map", "--source", "repo"], dir, { ...env, CODEWIKI_WORKSPACE_DIR: "" });
    expect(unset.status).toBe(78);
    expect(unset.stderr).toContain("No Workspace is configured");
  });

  it("keeps --help on the launcher, naming the commands", () => {
    const { status, stdout } = codewiki(["--help"], dir);
    expect(status).toBe(0);
    expect(stdout).toContain("codewiki <command>");
    expect(stdout).toContain("status");
  });
});
