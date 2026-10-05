/**
 * Real clones in a scratch directory, for tests whose subject is how git itself
 * answers: a shallow or partial clone, a Tracking ref that moved, a server that
 * would hand over any object it was asked for (ADR-0059). A fake GitPort can
 * only restate what its author believes git does; a scratch clone lets git
 * disagree.
 *
 * Isolation is `hermetic-git.ts`'s (no system config, every inherited `GIT_*`
 * variable dropped), with one difference: the global config is a real file with
 * settings in it rather than an empty one, because here the code under test
 * spawns git as well and must run under the same settings the harness does
 * ({@link hermeticScratch}'s `stubForCodeUnderTest`).
 *
 * - Identity and signing are pinned in that file, not per command, so a commit
 *   the code under test makes cannot fail for want of a `user.email`, nor ask a
 *   contributor's signing agent for a passphrase.
 * - `gc.auto 0` and `maintenance.auto false`: a detached gc still holding a pack
 *   open is what makes Windows refuse to delete the directory afterwards.
 * - `protocol.file.allow always`: every transport here is file://, which git
 *   2.38.1 and later refuse for submodules by default.
 * - `init.defaultBranch main`, so a server's HEAD names the branch a test
 *   pushed and its clone checks that out, whatever the machine's own default.
 * - An empty excludes file, because git reads `~/.config/git/ignore` even when
 *   no global config exists.
 *
 * Clones go through file:// URLs only: a local-path clone hardlinks the object
 * store and silently ignores `--depth` and `--filter`, so a "shallow" fixture
 * would be a full one.
 */

import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { vi } from "vitest";
import { hermeticEnv, runGit, type GitCallOptions, type GitResult } from "./hermetic-git";

export type HermeticScratch = {
  /** The scratch root: real, absolute, long-form (no Windows 8.3 short names). */
  dir: string;
  /** What a spawned process needs to run git as the harness does. */
  env: Record<string, string>;
  /**
   * Point this process's own git spawns (the code under test's) at the scratch
   * config: `vi.stubEnv`s `env` and clears every inherited `GIT_*` variable,
   * `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_NO_LAZY_FETCH` among
   * them, so a test that asserts the code sets one proves the code set it.
   * Undo with `vi.unstubAllEnvs()`.
   */
  stubForCodeUnderTest(): void;
  cleanup(): Promise<void>;
};

/**
 * The scratch every helper below runs git in. Module state because the helpers
 * take no handle; vitest isolates modules per test file, so it is per file.
 */
let active: { dir: string; spawnEnv: NodeJS.ProcessEnv } | null = null;

function spawnEnv(): NodeJS.ProcessEnv {
  if (!active) throw new Error("scratch-clones: call hermeticScratch() before any other helper.");
  return active.spawnEnv;
}

/** Git config reads a backslash as an escape; a quoted value survives `#` and `;`. */
function configPath(path: string): string {
  return `"${path.replace(/\\/g, "/").replace(/"/g, '\\"')}"`;
}

export async function hermeticScratch(): Promise<HermeticScratch> {
  // The promise realpath has realpath.native's semantics: it expands 8.3
  // short names (C:\Users\RUNNER~1), which git never prints, so a path a test
  // builds here compares equal to one git reports.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-scratch-")));
  const home = join(dir, "hermetic");
  await mkdir(home);
  const excludes = join(home, "global.gitignore");
  const globalConfig = join(home, "global.gitconfig").replace(/\\/g, "/");
  await writeFile(excludes, "", "utf8");
  await writeFile(
    globalConfig,
    [
      "[user]",
      "\tname = codewiki-test",
      "\temail = test@codewiki",
      "[commit]",
      "\tgpgSign = false",
      "[tag]",
      "\tgpgSign = false",
      "[core]",
      `\texcludesFile = ${configPath(excludes)}`,
      "[gc]",
      "\tauto = 0",
      "[maintenance]",
      "\tauto = false",
      '[protocol "file"]',
      "\tallow = always",
      "[init]",
      "\tdefaultBranch = main",
      "",
    ].join("\n"),
    "utf8",
  );

  const env = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const scratch = { dir, spawnEnv: hermeticEnv(globalConfig) };
  active = scratch;

  return {
    dir,
    env,
    stubForCodeUnderTest() {
      for (const name of Object.keys(process.env)) {
        // Windows environment names are case-insensitive.
        if (name.toUpperCase().startsWith("GIT_")) vi.stubEnv(name, undefined);
      }
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    },
    async cleanup() {
      if (active === scratch) active = null;
      await rmScratch(dir);
    },
  };
}

/** Git in the active scratch. Resolves on every exit code. */
export function scratchGitResult(
  cwd: string,
  args: readonly string[],
  opts: GitCallOptions = {},
): Promise<GitResult> {
  return runGit(spawnEnv(), cwd, args, opts);
}

/** Git in the active scratch. Rejects on a nonzero exit, with git's output. */
export function scratchGit(cwd: string, ...args: string[]): Promise<string> {
  return scratchGitOk(cwd, args);
}

async function scratchGitOk(cwd: string, args: readonly string[], opts: GitCallOptions = {}): Promise<string> {
  const result = await scratchGitResult(cwd, args, opts);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${result.code}: ${result.stderr}${result.stdout}`);
  }
  return result.stdout;
}

/**
 * A bare repository at `dir` to clone and fetch from. It serves filters and
 * any object asked for by sha, so a test that asserts nothing is fetched fails
 * when something is, rather than passing because the server refused.
 */
export async function bareServer(dir: string): Promise<{ path: string; url: string }> {
  await mkdir(dirname(dir), { recursive: true });
  await scratchGit(dirname(dir), "init", "--quiet", "--bare", dir);
  await scratchGit(dir, "config", "uploadpack.allowFilter", "true");
  await scratchGit(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  return { path: dir, url: pathToFileURL(dir).href };
}

/**
 * Write (string) or delete (null) the given repository-relative posix paths,
 * stage exactly those, and commit at `at` epoch **seconds** for both author and
 * committer, so a Lag span computed from the result is the same on every run.
 * Commits even when nothing changed: a commit touching no cited file is a
 * fixture in its own right. Returns the full sha.
 */
export async function commit(
  repo: string,
  files: Record<string, string | null>,
  message: string,
  at: number,
): Promise<string> {
  // Milliseconds would still parse, as a date some 50,000 years out.
  if (!Number.isInteger(at) || at < 0 || at >= 1e11) {
    throw new Error(`commit: 'at' must be whole epoch seconds, got ${at}.`);
  }
  const paths = Object.keys(files);
  for (const path of paths) {
    const absolute = join(repo, ...path.split("/"));
    const content = files[path];
    if (content === null) {
      await rm(absolute, { force: true });
    } else {
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, content, "utf8");
    }
  }
  if (paths.length > 0) {
    const staged = await scratchGitResult(repo, ["add", "--all", "--", ...paths], {
      env: { GIT_LITERAL_PATHSPECS: "1" },
    });
    if (staged.code !== 0) throw new Error(`git add exited ${staged.code}: ${staged.stderr}`);
  }
  const date = `@${at} +0000`;
  const made = await scratchGitResult(
    repo,
    ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", message],
    { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
  );
  if (made.code !== 0) throw new Error(`git commit exited ${made.code}: ${made.stderr}${made.stdout}`);
  return (await scratchGit(repo, "rev-parse", "HEAD")).trim();
}

export type CloneOptions = {
  depth?: number;
  filter?: "blob:none" | "tree:0";
  branch?: string;
  noCheckout?: boolean;
};

export async function cloneVia(url: string, dest: string, opts: CloneOptions = {}): Promise<void> {
  if (!url.startsWith("file://")) {
    throw new Error(`cloneVia: ${url} is not a file:// URL; a local-path clone ignores --depth and --filter.`);
  }
  const args = ["clone", "--quiet"];
  if (opts.depth !== undefined) args.push(`--depth=${opts.depth}`);
  if (opts.filter) args.push(`--filter=${opts.filter}`);
  if (opts.branch) args.push(`--branch=${opts.branch}`);
  if (opts.noCheckout) args.push("--no-checkout");
  await mkdir(dirname(dest), { recursive: true });
  await scratchGit(dirname(dest), ...args, "--", url, dest);
}

/** The `packs:` line of `count-objects -v`: a fetch that happened adds one. */
export async function packCount(repo: string): Promise<number> {
  const out = await scratchGit(repo, "count-objects", "-v");
  for (const line of out.split(/\r?\n/)) {
    const match = /^packs:\s*(\d+)\s*$/.exec(line);
    if (match) return Number(match[1]);
  }
  throw new Error(`count-objects -v printed no 'packs:' line in ${repo}.`);
}

/**
 * Remove a scratch tree. Retries because Windows refuses to delete a file some
 * process (an antivirus scan, a git that just exited) still holds open.
 */
export async function rmScratch(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/* ------------------------------------------------------------------------- */
/* The dogfood repository                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Set on every harness git call that reads a repository these tests did not
 * make. The partial-clone check is what keeps such a read off the network;
 * these make a case it misses fail instead of fetching lazily from a promisor
 * remote (GIT_NO_LAZY_FETCH, git 2.45 and later) or waiting on a credential
 * prompt (GIT_TERMINAL_PROMPT).
 */
const OFFLINE: Readonly<Record<string, string>> = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };

/** The directory these tests run from, inside whatever checkout or worktree that is. */
function dogfoodDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/**
 * The absolute common git dir of the repository holding `cwd`, so a linked
 * worktree resolves to the store its objects live in rather than to its own
 * per-worktree git dir.
 */
async function commonGitDir(cwd: string): Promise<string> {
  return resolve(cwd, (await scratchGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim());
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).trim();
}

/** `git config` entries matching `args`, as [key, value]; none when git exits 1. */
async function configEntries(gitDir: string, args: readonly string[]): Promise<Array<[string, string]>> {
  const result = await scratchGitResult(gitDir, ["config", "-z", ...args]);
  if (result.code === 1) return [];
  if (result.code !== 0) {
    throw new Error(`git config ${args.join(" ")} exited ${result.code}: ${result.stderr}`);
  }
  // -z: each entry is `key\nvalue\0`, or `key\0` for a key with no value.
  return result.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return newline < 0 ? [entry, ""] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
}

/**
 * Everything that makes git treat `gitDir` as a partial clone; empty when
 * nothing does. Git registers a promisor remote for a true
 * `remote.<name>.promisor`, for any `remote.<name>.partialclonefilter`, or for
 * `extensions.partialClone`; a `--filter` clone writes only the first two (the
 * extension is older git's marker). A `.promisor` pack whose remote keys were
 * since removed still means objects may be missing, so it counts too. Config
 * keys come back lowercased, which the patterns rely on.
 */
async function partialCloneEvidence(gitDir: string): Promise<string[]> {
  const evidence: string[] = [];
  const promisors = await configEntries(gitDir, ["--type=bool", "--get-regexp", String.raw`^remote\..*\.promisor$`]);
  for (const [key, value] of promisors) {
    if (value === "true") evidence.push(`${key} is true`);
  }
  const filters = await configEntries(gitDir, ["--get-regexp", String.raw`^remote\..*\.partialclonefilter$`]);
  const extension = await configEntries(gitDir, ["--get-regexp", String.raw`^extensions\.partialclone$`]);
  for (const [key, value] of [...filters, ...extension]) {
    evidence.push(`${key} is ${value}`);
  }
  const packDir = join(gitDir, "objects", "pack");
  const packs = await readdir(packDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const name of packs.filter((pack) => pack.endsWith(".promisor")).sort()) {
    evidence.push(`${join(packDir, name)} exists`);
  }
  return evidence;
}

async function historyBlockerIn(gitDir: string, sha: string): Promise<string | null> {
  const shallow = (await scratchGit(gitDir, "rev-parse", "--is-shallow-repository")).trim();
  if (shallow === "true") {
    return `the repository at ${gitDir} is shallow; fetch its full history (git fetch --unshallow, or actions/checkout fetch-depth: 0).`;
  }
  // Before anything that reads objects: a missing one would be fetched.
  const partial = await partialCloneEvidence(gitDir);
  if (partial.length > 0) {
    return `the repository at ${gitDir} is a partial clone (${partial.join("; ")}), so reading it could fetch from its promisor remote; run from a full clone.`;
  }
  const present = await scratchGitResult(gitDir, ["cat-file", "-e", `${sha}^{commit}`], { env: OFFLINE });
  if (present.code !== 0) {
    return `commit ${sha} is not in the repository at ${gitDir}; fetch it (git fetch origin main).`;
  }
  return null;
}

/**
 * Why the repository holding `cwd` cannot supply `sha` with its whole history
 * offline, or null when it can. A shallow repository may hold the commit but
 * not its ancestors, which would move every Lag count; a partial one would
 * fetch missing objects from its promisor remote, and these tests never touch
 * the network.
 *
 * Never rejects: a repository git cannot read is itself the reason. That is a
 * source tree with no `.git` (a release zip, a container build context), or a
 * checkout owned by another user whose `safe.directory` entry lives in the
 * real global config the harness hides. Either way a caller can still fail
 * under CI and skip elsewhere with the reason. The harness does not trust the
 * latter with `-c safe.directory`: the upload-pack {@link dogfoodClone}
 * spawns in the source never sees command-line config, and git 2.45.1 and
 * later check a local fetch source's ownership, so that would only turn this
 * skip into a failed fetch.
 */
export async function fullHistoryBlocker(cwd: string, sha: string): Promise<string | null> {
  let gitDir: string;
  try {
    gitDir = await commonGitDir(cwd);
  } catch (err) {
    return `no repository could be read at ${cwd}: ${errorText(err)}`;
  }
  try {
    return await historyBlockerIn(gitDir, sha);
  } catch (err) {
    return `the repository at ${gitDir} could not be read: ${errorText(err)}`;
  }
}

/** {@link fullHistoryBlocker} for the repository these tests run from. */
export function dogfoodCloneBlocker(sha: string): Promise<string | null> {
  return fullHistoryBlocker(dogfoodDir(), sha);
}

/**
 * A fresh full clone of the repository these tests run from, as it stood at
 * `sha`: refs/heads/main and refs/remotes/origin/main at `sha`, main checked
 * out, origin/HEAD naming origin/main, and nothing else. Only `sha`'s history
 * crosses (through a scratch bare server, by file://), so the clone is the same
 * on every machine however many other branches the source holds.
 * Check {@link dogfoodCloneBlocker} first.
 */
export async function dogfoodClone(sha: string, dest: string): Promise<string> {
  const source = pathToFileURL(await commonGitDir(dogfoodDir())).href;
  const server = await bareServer(`${dest}.origin.git`);
  // Protocol v2 serves a reachable sha without the source's uploadpack
  // settings, which belong to that repository and are not the test's to set.
  // OFFLINE reaches the upload-pack this spawns in the source: git strips only
  // repository-scoped variables (command-line config among them) from a local
  // transport's child.
  await scratchGitOk(
    server.path,
    [
      "-c", "protocol.version=2",
      "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
      source, `+${sha}:refs/heads/main`,
    ],
    { env: OFFLINE },
  );
  await cloneVia(server.url, dest, { branch: "main" });
  return dest;
}
