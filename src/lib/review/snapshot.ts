/**
 * Pin a Review's comparison (ADR-0070): resolve the requested refs once, to
 * full shas, and check both commits and the wiki version out into detached
 * worktrees. Nothing the person owns is touched: no switch, stash or reset of
 * their checkout, no write to their Pages or branches. The worktrees are this
 * module's own resources and every exit releases them.
 */

import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

import { acquireAnchor, type Anchor } from "@/lib/bench/anchor";
import { resolveRevision } from "@/lib/wiki/freshness/impact-io";
import { toPosixPath } from "@/lib/util/path";
import { deriveDeploymentShape } from "@/lib/wiki/placement/deployment-shape";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { REVIEW_POLICY_VERSION, type ReviewRequest, type ReviewSnapshot, type ReviewWiki } from "./types";
import { reviewWorktreeOptions, sweepOrphanedReviewWorktrees } from "./worktrees";

const execFile = promisify(execFileCb);

export type ReviewSnapshotErrorCode =
  | "not-a-repository"
  | "not-a-revision"
  | "no-merge-base"
  | "several-merge-bases"
  | "shallow"
  | "checkout-failed"
  | "cancelled";

export class ReviewSnapshotError extends Error {
  constructor(
    readonly code: ReviewSnapshotErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ReviewSnapshotError";
  }
}

/** A pinned snapshot and the checkouts it reads, until released. */
export type OpenReviewSnapshot = {
  snapshot: ReviewSnapshot;
  /** The source root inside `head`'s worktree. */
  headRoot: string;
  /** The source root inside `before`'s worktree. */
  beforeRoot: string;
  /** The pinned wiki dir, or null when the snapshot has no wiki. */
  wikiDir: string | null;
  /** Remove every worktree this snapshot made. Safe to call twice. */
  release(): Promise<void>;
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 60_000 });
  return stdout.trim();
}

async function resolve(cwd: string, revision: string): Promise<string> {
  try {
    return await resolveRevision(cwd, revision);
  } catch (err) {
    throw new ReviewSnapshotError("not-a-revision", err instanceof Error ? err.message : String(err));
  }
}

async function isShallow(cwd: string): Promise<boolean> {
  return (await git(cwd, ["rev-parse", "--is-shallow-repository"]).catch(() => "false")) === "true";
}

/** The one merge-base of two commits; none or several stop the snapshot. */
async function mergeBase(cwd: string, base: string, head: string): Promise<string> {
  const listed = await git(cwd, ["merge-base", "--all", base, head]).catch(() => "");
  const bases = listed.split("\n").filter(Boolean);
  if (bases.length === 1) return bases[0];
  if (bases.length > 1) {
    throw new ReviewSnapshotError(
      "several-merge-bases",
      `${base.slice(0, 12)} and ${head.slice(0, 12)} have ${bases.length} merge-bases; compare two commits explicitly instead.`,
    );
  }
  if (await isShallow(cwd)) {
    throw new ReviewSnapshotError("shallow", "No merge-base in this shallow clone; fetch full history, then try again.");
  }
  throw new ReviewSnapshotError("no-merge-base", `${base.slice(0, 12)} and ${head.slice(0, 12)} share no history.`);
}

function snapshotId(fields: Omit<ReviewSnapshot, "id">): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
}

/**
 * Open a snapshot of `request` in the repository `target` documents. The
 * wiki is read at `before` in the In-repo shape and at the Wiki repository's
 * current HEAD otherwise; with no wiki, discovery's Shared Page source is
 * unavailable. Never fetches.
 */
export async function openReviewSnapshot(
  target: WikiTarget,
  request: ReviewRequest,
  opts: { signal?: AbortSignal } = {},
): Promise<OpenReviewSnapshot> {
  const cancelled = () => {
    if (opts.signal?.aborted) throw new ReviewSnapshotError("cancelled", "The review was cancelled.");
  };
  let repository: string;
  try {
    repository = await git(target.cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new ReviewSnapshotError("not-a-repository", `${target.cwd} is not inside a git work tree.`);
  }
  const sourceRel = toPosixPath(relative(await realpath(repository), await realpath(target.cwd)));

  const requested = request.comparison === "branch" ? { base: request.base, head: request.head } : { base: request.before, head: request.head };
  const head = await resolve(target.cwd, requested.head);
  const named = await resolve(target.cwd, requested.base);
  const before = request.comparison === "branch" ? await mergeBase(target.cwd, named, head) : named;
  cancelled();

  // A server killed with a review open left its worktrees behind; take them back first.
  await sweepOrphanedReviewWorktrees(repository).catch(() => []);

  const held: Anchor[] = [];
  const release = async () => {
    const all = held.splice(0);
    await Promise.allSettled(all.map((anchor) => anchor.release()));
  };
  const take = async (repo: string, sha: string) => {
    try {
      const anchor = await acquireAnchor(repo, sha, reviewWorktreeOptions());
      held.push(anchor);
      return anchor;
    } catch (err) {
      throw new ReviewSnapshotError("checkout-failed", `Could not check out ${sha.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  try {
    const headTree = await take(repository, head);
    cancelled();
    const beforeTree = await take(repository, before);
    cancelled();

    let wiki: ReviewWiki;
    let wikiDir: string | null = null;
    const shape = await deriveDeploymentShape(target);
    if (shape.kind === "in-repo") {
      wiki = { kind: "in-repo", commit: before, wikiRel: shape.wikiRel };
      wikiDir = join(beforeTree.root, shape.wikiRel);
    } else if (shape.kind === "wiki-repository") {
      const wikiTop = await git(target.wikiDir, ["rev-parse", "--show-toplevel"]).catch(() => null);
      // An ignored or gitlinked wiki dir inside the code's work tree answers
      // with the code's own top level: no commit of it holds the Pages.
      const ownRepository = wikiTop !== null && (await realpath(wikiTop)) !== (await realpath(repository));
      const wikiHead = wikiTop && ownRepository ? await git(wikiTop, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => null) : null;
      if (wikiTop && wikiHead) {
        const wikiRel = toPosixPath(relative(await realpath(wikiTop), await realpath(target.wikiDir)));
        const wikiTree = await take(wikiTop, wikiHead);
        wiki = { kind: "wiki-repository", commit: wikiHead, wikiRel };
        wikiDir = join(wikiTree.root, wikiRel);
      } else {
        wiki = { kind: "unavailable", reason: `The wiki dir is in no commit to pin (${shape.why}).` };
      }
    } else {
      wiki = { kind: "unavailable", reason: shape.why };
    }
    if (wikiDir && !(await stat(wikiDir).then((s) => s.isDirectory(), () => false))) {
      wiki = { kind: "unavailable", reason: `No wiki dir at ${wiki.kind === "unavailable" ? "the pinned commit" : wiki.commit.slice(0, 12)}.` };
      wikiDir = null;
    }
    cancelled();

    const fields = { repository, sourceRel, comparison: request.comparison, requested, before, head, wiki, policy: REVIEW_POLICY_VERSION };
    return {
      snapshot: { id: snapshotId(fields), ...fields },
      headRoot: join(headTree.root, sourceRel),
      beforeRoot: join(beforeTree.root, sourceRel),
      wikiDir,
      release,
    };
  } catch (err) {
    await release();
    throw err;
  }
}

/** Run `fn` against an open snapshot, releasing it however `fn` ends. */
export async function withReviewSnapshot<T>(
  target: WikiTarget,
  request: ReviewRequest,
  fn: (open: OpenReviewSnapshot) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  const open = await openReviewSnapshot(target, request, opts);
  try {
    return await fn(open);
  } finally {
    await open.release();
  }
}
