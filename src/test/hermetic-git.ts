/**
 * The git binary for tests that drive it in scratch repositories, cut off from
 * the machine's git setup and from whatever process launched vitest, so an
 * assertion about git's behavior cannot pass or fail because of either.
 *
 * - System and global config are not read: `GIT_CONFIG_NOSYSTEM`, and
 *   `GIT_CONFIG_GLOBAL` naming an empty file (git 2.32 or later). Otherwise a
 *   contributor's `status.showUntrackedFiles=no` makes a clean-status assertion
 *   pass vacuously, and a global `core.hooksPath` runs their hooks on the
 *   scratch commits. Callers still pass `--untracked-files=normal` to every
 *   `status --porcelain`, so an older git that ignores `GIT_CONFIG_GLOBAL`
 *   cannot hide an untracked file either.
 * - Every inherited `GIT_*` variable is dropped. Run from inside a git hook,
 *   the tests would inherit `GIT_DIR` or `GIT_INDEX_FILE` and aim these
 *   commands at the calling repository.
 * - Identity and signing are pinned per command, since the global config that
 *   would carry them is gone, and the default excludes file (which git reads
 *   from `~/.config/git/ignore` even without a global config) is replaced by an
 *   empty one.
 */

import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type GitResult = { code: number; stdout: string; stderr: string };

export type HermeticGit = {
  /** Resolves on every exit code: a merge conflict is an outcome, not an error. */
  git(cwd: string, ...args: string[]): Promise<GitResult>;
  /** Rejects on a nonzero exit, with git's output in the message. */
  gitOk(cwd: string, ...args: string[]): Promise<string>;
  /** Removes the scratch config. */
  dispose(): Promise<void>;
};

/**
 * The environment every hermetic spawn runs under: this process's, minus every
 * `GIT_*` variable, reading no system config and `globalConfig` as the global
 * one. Exported for `scratch-clones.ts`, whose global config carries settings
 * the code under test must see too, so both harnesses strip the same names.
 */
export function hermeticEnv(globalConfig: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    // Windows environment names are case-insensitive.
    if (name.toUpperCase().startsWith("GIT_")) delete env[name];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = globalConfig;
  return env;
}

export type GitCallOptions = {
  /**
   * Set over the hermetic environment for this one call only, such as a
   * pinned `GIT_COMMITTER_DATE`, so a value one call needs cannot leak into
   * the next.
   */
  env?: Readonly<Record<string, string>>;
};

/** One git spawn under `env`. Resolves on every exit code. */
export async function runGit(
  env: NodeJS.ProcessEnv,
  cwd: string,
  args: readonly string[],
  opts: GitCallOptions = {},
): Promise<GitResult> {
  try {
    const { stdout, stderr } = await run("git", [...args], {
      cwd,
      env: opts.env ? { ...env, ...opts.env } : env,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

export async function createHermeticGit(): Promise<HermeticGit> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "hermetic-git-")));
  const globalConfig = join(scratch, "global.gitconfig");
  const excludes = join(scratch, "global.gitignore");
  await writeFile(globalConfig, "", "utf8");
  await writeFile(excludes, "", "utf8");

  const env = hermeticEnv(globalConfig);
  const pinned = [
    "-c", "user.email=test@codewiki",
    "-c", "user.name=codewiki-test",
    "-c", "commit.gpgsign=false",
    "-c", `core.excludesFile=${excludes}`,
  ];

  const git = (cwd: string, ...args: string[]): Promise<GitResult> =>
    runGit(env, cwd, [...pinned, ...args]);

  const gitOk = async (cwd: string, ...args: string[]): Promise<string> => {
    const result = await git(cwd, ...args);
    if (result.code !== 0) {
      throw new Error(`git ${args.join(" ")} exited ${result.code}: ${result.stderr}${result.stdout}`);
    }
    return result.stdout;
  };

  return {
    git,
    gitOk,
    dispose: () => rm(scratch, { recursive: true, force: true }),
  };
}
