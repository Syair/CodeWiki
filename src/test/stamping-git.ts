/**
 * A fake GitPort a stamping write accepts, for tests of the flows that write
 * Pages (ADR-0059, I2).
 *
 * A flat `createFakeGit({ headSha })` can no longer stamp: the stamp check
 * places HEAD's full sha on the Tracking ref's first-parent line, and a flat
 * fixture has no graph, so `headFullSha` fails and every write is refused
 * anchor-unavailable. This models the ordinary clone instead: a linear
 * first-parent history with `refs/heads/main` and `refs/remotes/origin/main`
 * both at HEAD, a work tree whose top level is the source root (so the
 * deployment shape is in-repo), and a git new enough to honour
 * `GIT_NO_LAZY_FETCH`. The options move HEAD off that line in the ways I2
 * words differently.
 *
 * Every sha is derived from its parent and a label, so two fixtures that
 * describe the same history name the same commits, and two that differ never
 * share one. The placement memos are process-wide and keyed by commit, so a
 * sha reused for a different history would let one test read another's line.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { type GitPort } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph, type FakeGitFixture, type FakeGraphCommit } from "@/test/fake-git";

export type StampingGitOptions = Omit<FakeGitFixture, "headSha" | "graph" | "trunkHistory"> & {
  /** The source root, which the modelled work tree's top level is. */
  cwd: string;
  /** HEAD is one commit on local main that origin/main lacks. */
  unpushed?: boolean;
  /** HEAD is the tip of this branch, one commit off the trunk's line. */
  branch?: string;
  /** HEAD is detached at a commit on neither line. */
  detached?: boolean;
  /** The clone has no Tracking ref: local main only, as in a never-fetched clone. */
  noTracking?: boolean;
  /** First-parent commits under the trunk tip. Default 0: the tip is a root. */
  extraCommits?: number;
  /**
   * HEAD and local main sit this many first-parent commits under the Tracking
   * ref's tip: a Checkout-behind clone. HEAD is still on the line, so I2
   * accepts its stamp, while evidence nearer the tip is newer than it (I6).
   * Needs at least that many `extraCommits`.
   */
  behind?: number;
  /**
   * Paths under the source root that `check-ignore` reports, a directory with
   * its trailing slash. Ignoring the wiki dir (`[".codewiki/"]`) models the
   * wiki-repository shape (ADR-0059), where an absent value may simply be
   * newer than the code clone's last fetch.
   */
  ignored?: string[];
  /**
   * Paths under the source root that the index holds as gitlinks. A gitlink
   * at or above the wiki dir models a Wiki repository added as a submodule;
   * the fake has one work tree, so the shape reads it as `gitlink`.
   */
  gitlinks?: string[];
  /** GitPort methods that time out (see {@link FakeCommitGraph.timeouts}). */
  timeouts?: (keyof GitPort)[];
};

export type StampingGit = {
  git: GitPort;
  /** HEAD's full sha. */
  head: string;
  /** What a stamping write records for HEAD: its first 12 hex digits. */
  stamp: string;
  /** The trunk's first-parent line, newest first: `line[0]` is origin/main's tip. */
  line: string[];
  /**
   * The graph the fake reads on every call, for a test that moves a ref or
   * adds a commit mid-run, as a concurrent fetch or branch deletion would.
   */
  graph: FakeCommitGraph;
};

function commitSha(parent: string | null, label: string): string {
  return createHash("sha1")
    .update(`${parent ?? "root"}\u0000${label}`)
    .digest("hex");
}

/** The directory as git prints it: Windows 8.3 short names expanded. */
function longPath(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

export function stampingGit(opts: StampingGitOptions): StampingGit {
  const {
    cwd,
    unpushed = false,
    branch,
    detached = false,
    noTracking = false,
    extraCommits = 0,
    behind = 0,
    ignored,
    gitlinks,
    timeouts,
    ...flat
  } = opts;
  const offLine = [unpushed, branch !== undefined, detached].filter(Boolean).length;
  if (offLine > 1) {
    throw new Error("stampingGit: choose at most one of unpushed, branch and detached.");
  }
  if (behind > extraCommits || (behind > 0 && offLine > 0)) {
    throw new Error("stampingGit: behind needs that many extraCommits, and HEAD on the line.");
  }
  const trunk = flat.trunk?.name ?? "main";

  const commits: FakeGraphCommit[] = [];
  let tip: string | null = null;
  for (let index = 0; index <= extraCommits; index += 1) {
    const sha = commitSha(tip, `trunk ${index}`);
    commits.push({ sha, parents: tip ? [tip] : [], committedAt: index * 1000 });
    tip = sha;
  }
  const trunkTip = tip!;
  const line = commits.map((commit) => commit.sha).reverse();

  const checkedOut = line[behind];
  const refs: Record<string, string> = { [`refs/heads/${trunk}`]: checkedOut };
  if (!noTracking) refs[`refs/remotes/origin/${trunk}`] = trunkTip;

  let head = checkedOut;
  if (unpushed || branch !== undefined || detached) {
    const label = unpushed ? "unpushed" : branch !== undefined ? `branch ${branch}` : "detached";
    head = commitSha(trunkTip, label);
    commits.push({ sha: head, parents: [trunkTip], committedAt: (extraCommits + 1) * 1000 });
    if (unpushed) refs[`refs/heads/${trunk}`] = head;
    if (branch !== undefined) refs[`refs/heads/${branch}`] = head;
  }

  const graph: FakeCommitGraph = {
    commits,
    refs,
    head,
    gitVersion: "2.45.0",
    workTree: {
      toplevel: longPath(cwd),
      ...(ignored ? { ignored } : {}),
      ...(gitlinks ? { gitlinks } : {}),
    },
    ...(timeouts ? { timeouts } : {}),
  };
  return {
    git: createFakeGit({ ...flat, graph }),
    head,
    stamp: head.slice(0, 12),
    line,
    graph,
  };
}
