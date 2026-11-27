/**
 * Anchoring a benchmark run to a commit (COD-205).
 *
 * A `git worktree` checkout of the anchor sha pins the source tree *and*
 * `.codewiki/` in one step, and pins them consistently: the wiki at that sha is
 * the wiki those sources actually had. Maintaining a separate wiki fixture
 * would reintroduce exactly the skew this avoids.
 *
 * This does not extend {@link GitPort}. That port is deliberately read-only;
 * worktree creation mutates the repository and must fail loudly, so it stays
 * here. It still spawns through the port's one runner ({@link runGit}), so it
 * gets the same timeout, `GIT_NO_LAZY_FETCH` and argv discipline,
 * and its shas pass the port's shape check ({@link isSha}).
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isSha, runGit } from "@/lib/git";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { readWikiPolicy } from "@/lib/wiki/placement/policy";

/** A worktree checkout writes the whole tree, which outlasts a probe's deadline. */
const TIMEOUT_MS = 60_000;

export class AnchorError extends Error {}

/** A checked-out commit, and the obligation to remove it again. */
export type Anchor = {
  /** Absolute path to the anchored source root. */
  root: string;
  /** Absolute path to `.codewiki/` inside that root. */
  wikiDir: string;
  /** The sha as git resolved it. */
  sha: string;
  /** Remove the worktree. Safe to call twice. */
  release(): Promise<void>;
};

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args, { timeoutMs: TIMEOUT_MS });
  if (result.ok) return result.stdout;
  const subcommand = args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c") ?? args[0];
  const why =
    result.kind === "timeout"
      ? `timed out after ${TIMEOUT_MS / 1000}s`
      : result.kind === "spawn"
        ? `could not start (${result.code})`
        : result.stderr.trim() || `exited ${result.code ?? "on a signal"}`;
  throw new AnchorError(`git ${subcommand} failed: ${why}`);
}

/**
 * Check `sha` out into a detached worktree under the OS temp directory.
 *
 * The caller owns {@link Anchor.release}; a leaked worktree stays registered in
 * the parent repo's metadata, so `git worktree list` accumulates entries that
 * outlive the process.
 */
export async function acquireAnchor(repoRoot: string, sha: string): Promise<Anchor> {
  if (!isSha(sha)) {
    throw new AnchorError(
      `anchor "${sha}" is not a hex git object name — refusing to pass it to git`,
    );
  }

  const parent = await mkdtemp(join(tmpdir(), "codewiki-anchor-"));
  // `worktree add` requires a path that does not yet exist.
  const root = join(parent, "tree");

  try {
    await git(repoRoot, ["worktree", "add", "--detach", root, sha]);
  } catch (err) {
    await rm(parent, { recursive: true, force: true });
    throw err;
  }

  let released = false;
  return {
    root,
    wikiDir: join(root, WIKI_DIR),
    sha,
    async release() {
      if (released) return;
      released = true;
      // Force: the benchmark may have written into the tree (a generated Page),
      // and a dirty worktree is refused by a plain remove.
      try {
        await git(repoRoot, ["worktree", "remove", "--force", root]);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    },
  };
}

/** Run `fn` against an anchored checkout, releasing it however `fn` ends. */
export async function withAnchor<T>(
  repoRoot: string,
  sha: string,
  fn: (anchor: Anchor) => Promise<T>,
): Promise<T> {
  const anchor = await acquireAnchor(repoRoot, sha);
  try {
    return await fn(anchor);
  } finally {
    await anchor.release();
  }
}

/** A diff case's checkout: the new sources under the old wiki (COD-212). */
export type DiffAnchor = Anchor & {
  /** The sha whose wiki the checkout carries. */
  shaBefore: string;
  /** Source files that differ between the two shas, repository-relative. */
  changedPaths: string[];
  /**
   * A remote name whose `<trunk>` tracking ref points at this checkout's HEAD,
   * which the case reads through `createSystemGit({ trunkRemote })`. See
   * {@link acquireDiffAnchor}.
   */
  trunkRemote: string;
};

/**
 * The trunk the restored wiki's policy names, or `main` when it names none.
 * A corrupt policy fails the case, as it fails every other reader: guessing
 * `main` would measure against a trunk the wiki never agreed on.
 */
async function trunkOf(wikiDir: string): Promise<string> {
  const policy = await readWikiPolicy(wikiDir);
  return typeof policy?.trunk === "string" && policy.trunk ? policy.trunk : "main";
}

/** The identity the synthetic wiki-restore commit is made under; never the user's. */
const BENCH_IDENTITY = [
  "-c",
  "user.name=codewiki-bench",
  "-c",
  "user.email=bench@codewiki.invalid",
];

/**
 * Check out `shaAfter` with the wiki directory exactly as it was at
 * `shaBefore` — the wiki describing the old code, which is the premise of the
 * diff-refresh workflow.
 *
 * The restored wiki is committed on the detached worktree, under a bench
 * identity, so the checkout is clean the way a developer's is after they
 * commit a code change and before anyone refreshes the wiki. Refresh treats a
 * dirty tree as a reason to refuse, so leaving it dirty would measure that
 * refusal instead. The commit has no ref and lives only in the temporary
 * worktree's history. When the change never touched the wiki, nothing is
 * restored and nothing is committed.
 *
 * Refresh stamps a Page only from the trunk's first-parent line, and
 * a gold `shaAfter` is often a commit on a merged branch rather than on it. The
 * workflow's real premise is "this change has landed on the trunk and the wiki
 * has not caught up", so the anchor makes that true for this checkout alone: a
 * private tracking ref, `refs/remotes/<trunkRemote>/<trunk>`, points at HEAD,
 * and the driver reads with a GitPort pinned to that remote (`createSystemGit`).
 * The ref is deleted on release. It never touches the user's own remotes.
 */
export async function acquireDiffAnchor(
  repoRoot: string,
  shaBefore: string,
  shaAfter: string,
): Promise<DiffAnchor> {
  if (!isSha(shaBefore)) {
    throw new AnchorError(
      `diff base "${shaBefore}" is not a hex git object name — refusing to pass it to git`,
    );
  }
  const anchor = await acquireAnchor(repoRoot, shaAfter);
  try {
    const changedPaths = (await git(anchor.root, ["diff", "--name-only", "-z", shaBefore, shaAfter]))
      .split("\0")
      .filter((path) => path && !isWikiPath(path));

    // Remove the wiki, then restore it from the old sha: a Page added between
    // the two shas must disappear, which `checkout <sha> -- dir` alone leaves.
    await rm(anchor.wikiDir, { recursive: true, force: true });
    const before = await git(anchor.root, ["ls-tree", "--name-only", shaBefore, "--", WIKI_DIR]);
    if (before.trim()) {
      await git(anchor.root, ["checkout", shaBefore, "--", WIKI_DIR]);
    }
    await git(anchor.root, ["add", "--all", "--", WIKI_DIR]);
    const restored = await git(anchor.root, ["status", "--porcelain", "--", WIKI_DIR]);
    if (restored.trim()) {
      await git(anchor.root, [
        ...BENCH_IDENTITY,
        "commit",
        "--quiet",
        "-m",
        `bench: wiki as of ${shaBefore} over sources at ${shaAfter}`,
      ]);
    }

    const trunkRemote = `codewiki-bench-${randomBytes(4).toString("hex")}`;
    const trunkRef = `refs/remotes/${trunkRemote}/${await trunkOf(anchor.wikiDir)}`;
    await git(anchor.root, ["update-ref", trunkRef, "HEAD"]);
    return {
      ...anchor,
      shaBefore,
      changedPaths,
      trunkRemote,
      async release() {
        try {
          await git(anchor.root, ["update-ref", "-d", trunkRef]);
        } catch {
          // The worktree removal below still runs; a stray ref is inert.
        }
        await anchor.release();
      },
    };
  } catch (err) {
    await anchor.release();
    throw err;
  }
}

/**
 * Commit what a study changed inside its anchored worktree, under the bench's
 * identity, so the change is part of the tree an Agent's file universe (git's
 * tracked files) is read from. Nothing to commit is no error.
 */
export async function commitAnchorChange(anchor: Anchor, message: string): Promise<void> {
  await git(anchor.root, ["add", "--all"]);
  if (!(await git(anchor.root, ["status", "--porcelain"])).trim()) return;
  await git(anchor.root, [...BENCH_IDENTITY, "commit", "--quiet", "-m", message]);
}

/** Run `fn` against a diff anchor, releasing it however `fn` ends. */
export async function withDiffAnchor<T>(
  repoRoot: string,
  shaBefore: string,
  shaAfter: string,
  fn: (anchor: DiffAnchor) => Promise<T>,
): Promise<T> {
  const anchor = await acquireDiffAnchor(repoRoot, shaBefore, shaAfter);
  try {
    return await fn(anchor);
  } finally {
    await anchor.release();
  }
}

function isWikiPath(path: string): boolean {
  return path === WIKI_DIR || path.startsWith(`${WIKI_DIR}/`);
}
