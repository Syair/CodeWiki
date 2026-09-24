import { exec as execCb } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeGit,
  fetchHeadUrl,
  isBranchName,
  systemGit,
  TRUNK_REMOTE_ENV,
} from "./git";

const exec = promisify(execCb);

async function git(
  cwd: string,
  args: string,
  env?: Record<string, string>,
): Promise<string> {
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd, ...(env ? { env: { ...process.env, ...env } } : {}) },
  );
  return stdout.trim();
}

/**
 * One fixture repo for the whole suite (the integration knowledge is tested
 * once — consumers use `createFakeGit`):
 *
 *   base commit:  src/auth/login.ts, src/util.ts, README.md
 *   second commit: renames src/util.ts → src/helpers.ts, edits login.ts
 *   working tree:  uncommitted edit to README.md, untracked scratch.txt
 */
let dir: string;
let plainDir: string;
let baseSha: string;
let baseFullSha: string;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-git-")));
  await git(dir, "init -q");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src/login.ts"), "export const login = 1;\n");
  await writeFile(join(dir, "src/util.ts"), "export const util = 1;\n");
  await writeFile(join(dir, "README.md"), "# Repo\n");
  await git(dir, "add -A");
  await git(dir, 'commit -q -m "base"');
  baseSha = await git(dir, "rev-parse --short HEAD");
  baseFullSha = await git(dir, "rev-parse HEAD");

  await rename(join(dir, "src/util.ts"), join(dir, "src/helpers.ts"));
  await writeFile(join(dir, "src/login.ts"), "export const login = 2;\n");
  await git(dir, "add -A");
  await git(dir, 'commit -q -m "rename + edit"');

  await writeFile(join(dir, "README.md"), "# Repo (edited)\n");
  await writeFile(join(dir, "scratch.txt"), "untracked\n");

  plainDir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-git-plain-")));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(plainDir, { recursive: true, force: true });
});

describe("systemGit", () => {
  it("headSha returns the short sha, null outside a repo", async () => {
    expect(await systemGit.headSha(dir)).toMatch(/^[0-9a-f]{7,}$/);
    expect(await systemGit.headSha(plainDir)).toBeNull();
  });

  it("changedFilesSince sees committed and uncommitted changes as posix paths", async () => {
    const changed = await systemGit.changedFilesSince(dir, baseSha);
    expect(changed).not.toBeNull();
    expect(changed).toContain("src/login.ts");
    expect(changed).toContain("src/helpers.ts");
    expect(changed).toContain("README.md"); // uncommitted working-tree edit
  });

  it("changedFilesSince returns null for an unknown baseline", async () => {
    expect(await systemGit.changedFilesSince(dir, "deadbeef")).toBeNull();
  });

  it("renamedFilesSince maps old → new path", async () => {
    const renames = await systemGit.renamedFilesSince(dir, baseSha);
    expect(renames?.get("src/util.ts")).toBe("src/helpers.ts");
  });

  it("showFileAtSha recovers historical contents, null when absent", async () => {
    expect(await systemGit.showFileAtSha(dir, baseSha, "src/login.ts")).toBe(
      "export const login = 1;\n",
    );
    expect(await systemGit.showFileAtSha(dir, baseSha, "src/helpers.ts")).toBeNull();
  });

  it("accepts a full-length sha, not just the abbreviation", async () => {
    expect(await systemGit.changedFilesSince(dir, baseFullSha)).toContain(
      "src/login.ts",
    );
  });

  it("rejects a sha that is not a sha before it becomes argv", async () => {
    // `--output=<path>` is a real `git diff` option: reaching argv, it exits 0
    // having truncated <path>. Frontmatter shas come from the scanned repo, so
    // the shape check is the boundary — every call degrades to the usual null.
    const victim = join(dir, "INJECTED.txt");
    const payload = `--output=${victim}`;

    expect(await systemGit.changedFilesSince(dir, payload)).toBeNull();
    expect(await systemGit.renamedFilesSince(dir, payload)).toBeNull();
    expect(await systemGit.showFileAtSha(dir, payload, "src/login.ts")).toBeNull();
    expect(existsSync(victim)).toBe(false);

    // Neighbouring shapes: an upstream-ref, a pathspec, and an empty value.
    for (const bad of ["HEAD", "-", "", "../etc", "abc", "dead beef", "abcdefg;"]) {
      expect(await systemGit.changedFilesSince(dir, bad)).toBeNull();
    }
  });

  it("listFiles lists tracked files; untracked included only on request", async () => {
    const tracked = await systemGit.listFiles(dir);
    expect(tracked).toContain("src/helpers.ts");
    expect(tracked).not.toContain("scratch.txt");
    const all = await systemGit.listFiles(dir, { untracked: true });
    expect(all).toContain("scratch.txt");
    expect(await systemGit.listFiles(plainDir)).toBeNull();
  });

  it("listFilesWithShas vouches a sha only where the working tree matches the index", async () => {
    const shas = await systemGit.listFilesWithShas(dir);
    expect(shas).not.toBeNull();
    // Clean tracked file: the vouched sha is the index blob.
    expect(shas!.get("src/helpers.ts")).toBe(await git(dir, "rev-parse :src/helpers.ts"));
    // Unstaged edit: the index blob no longer describes the working tree.
    expect(shas!.get("README.md")).toBeNull();
    // Untracked files have no index entry at all.
    expect(shas!.has("scratch.txt")).toBe(false);
    expect(await systemGit.listFilesWithShas(plainDir)).toBeNull();
  });
});

/**
 * The Trunk seam (ADR-0040). Its whole value is a distinction ordinary
 * ancestry cannot make, so this fixture builds the shape that separates them:
 * a side branch merged back into the trunk. Its commit *is* an ancestor of the
 * trunk tip, and holds no position in the first-parent order Lag counts.
 */
describe("systemGit trunk operations", () => {
  let repo: string;
  let mainTip: string;
  let mergedTip: string;
  let sideSha: string;

  beforeAll(async () => {
    repo = await realpath(await mkdtemp(join(tmpdir(), "codewiki-trunk-")));
    await git(repo, "init -q -b main");
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "base"');

    await git(repo, "checkout -q -b feature");
    await writeFile(join(repo, "b.txt"), "b\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "side"');
    sideSha = await git(repo, "rev-parse --short HEAD");

    await git(repo, "checkout -q main");
    await writeFile(join(repo, "c.txt"), "c\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "trunk work"');
    mainTip = await git(repo, "rev-parse --short HEAD");

    await git(repo, 'merge -q --no-ff -m "merge feature" feature');
    mergedTip = await git(repo, "rev-parse --short HEAD");
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("firstParentContains excludes a merged side-branch commit it still descends from", async () => {
    // Ancestry says yes; first-parent says no — and only the second is a
    // position in the total order an anchor has to survive in.
    await expect(
      git(repo, `merge-base --is-ancestor ${sideSha} main`),
    ).resolves.toBe("");
    expect(await systemGit.firstParentContains(repo, "main", sideSha)).toBe(false);

    expect(await systemGit.firstParentContains(repo, "main", mergedTip)).toBe(true);
    expect(await systemGit.firstParentContains(repo, "main", mainTip)).toBe(true);
  });

  it("firstParentContains reports null — not false — when git cannot answer", async () => {
    expect(await systemGit.firstParentContains(repo, "no-such-branch", mainTip)).toBeNull();
    expect(await systemGit.firstParentContains(repo, "main", "not-a-sha")).toBeNull();
    expect(await systemGit.firstParentContains(plainDir, "main", "abc1234")).toBeNull();
  });

  it("reads the checked-out branch, and names a detached HEAD as such", async () => {
    expect(await systemGit.currentBranch(repo)).toBe("main");
    await git(repo, `checkout -q --detach ${mainTip}`);
    expect(await systemGit.currentBranch(repo)).toBe("HEAD");
    await git(repo, "checkout -q main");
    expect(await systemGit.currentBranch(plainDir)).toBeNull();
  });

  it("firstParentHistory walks only the trunk line, newest first, with touched files", async () => {
    const history = await systemGit.firstParentHistory(repo, "main");

    expect(history).not.toBeNull();
    if (!history) return;
    // merge, trunk work, base — the side commit holds no first-parent position,
    // which is exactly what Lag counts against (ADR-0041).
    expect(history).toHaveLength(3);
    expect(history[0].sha.startsWith(mergedTip)).toBe(true);
    expect(history[1].sha.startsWith(mainTip)).toBe(true);
    expect(history[1].files).toEqual(["c.txt"]);
    expect(history.every((commit) => commit.committedAt > 0)).toBe(true);
    // A merge commit against first-parent reports what the merge brought in.
    expect(history[0].files).toContain("b.txt");
  });

  it("firstParentHistory bounds the walk, and reports null when git cannot answer", async () => {
    const bounded = await systemGit.firstParentHistory(repo, "main", { limit: 2 });

    expect(bounded).toHaveLength(2);
    expect(await systemGit.firstParentHistory(repo, "no-such-branch")).toBeNull();
    // A hostile policy value never reaches git's argv.
    expect(await systemGit.firstParentHistory(repo, "--upload-pack=evil")).toBeNull();
    expect(await systemGit.firstParentHistory(plainDir, "main")).toBeNull();
  });

  it("resolves local branch existence and an unset origin/HEAD", async () => {
    expect(await systemGit.localBranchExists(repo, "main")).toBe(true);
    expect(await systemGit.localBranchExists(repo, "feature")).toBe(true);
    expect(await systemGit.localBranchExists(repo, "develop")).toBe(false);
    // A hostile policy value never reaches git's argv.
    expect(await systemGit.localBranchExists(repo, "--upload-pack=evil")).toBe(false);
    // No remote configured, so detection must fall through to its probes.
    expect(await systemGit.originDefaultBranch(repo)).toBeNull();
  });
});

/**
 * Local trunk vs the clone's Tracking ref. CodeWiki never fetches (ADR-0040),
 * so the comparison reads the ref exactly as the last fetch left it, counts
 * first-parent commits as Lag does, and says which ref it read and when.
 *
 *   seed:         one base commit on main, cloned bare into `origin.git`
 *   there:        a clone that lands a two-commit feature on origin/main through
 *                 a --no-ff merge (three new commits, one first-parent), pushes
 *                 `feature` too, then is cloned bare into `upstream.git`; it
 *                 never fetches
 *   unfetched:    cloned before that push and never fetched since
 *   fetched:      cloned before that push, fetched after it, with a linked
 *                 worktree that has never fetched
 *   diverged:     cloned before that push, one local commit, fetched after it,
 *                 then fetched again from a linked worktree of its own
 *   fresh:        cloned after that push
 *   forked:       cloned before that push, `upstream` added and fetched, and
 *                 main's upstream set to `upstream/main`; origin never fetched
 *   unconfigured: `forked` with main's upstream unset
 *   aside:        `forked`, plus a linked worktree that then fetched origin
 *   narrow:       cloned before that push, then fetched only `origin feature`
 *   failed:       cloned before that push, fetched after it (its reflog entry
 *                 pinned), then a fetch of a missing remote failed
 *
 * Every state is its own clone, built once here, so each case only reads: no
 * case depends on another having run first, and none runs git setup inside
 * an `it` under the default per-test timeout. FETCH_HEAD times are pinned
 * with `utimes`, and reflog times with GIT_COMMITTER_DATE, so each case can
 * name the exact fetch it expects to see.
 */
describe("systemGit tracking-ref comparison", () => {
  const FETCHED_AT = Date.UTC(2026, 8, 20, 12, 0, 0);
  const WORKTREE_FETCHED_AT = Date.UTC(2026, 8, 21, 12, 0, 0);
  const REFLOGGED_AT = Date.UTC(2026, 8, 19, 12, 0, 0);
  let root: string;
  let seed: string;
  let seedSha: string;
  let there: string;
  let unfetched: string;
  let fetched: string;
  let fetchedWorktree: string;
  let diverged: string;
  let divergedWorktree: string;
  let divergedTip: string;
  let fresh: string;
  let forked: string;
  let unconfigured: string;
  let aside: string;
  let asideWorktree: string;
  let narrow: string;
  let failed: string;
  let startedAt: number;

  beforeAll(async () => {
    startedAt = Date.now();
    root = await realpath(await mkdtemp(join(tmpdir(), "codewiki-origin-")));
    seed = join(root, "seed");
    const origin = join(root, "origin.git");
    const upstream = join(root, "upstream.git");
    there = join(root, "there");
    unfetched = join(root, "unfetched");
    fetched = join(root, "fetched");
    fetchedWorktree = join(root, "fetched-wt");
    diverged = join(root, "diverged");
    divergedWorktree = join(root, "diverged-wt");
    fresh = join(root, "fresh");
    forked = join(root, "forked");
    unconfigured = join(root, "unconfigured");
    aside = join(root, "aside");
    asideWorktree = join(root, "aside-wt");
    narrow = join(root, "narrow");
    failed = join(root, "failed");

    await mkdir(seed);
    await git(seed, "init -q -b main");
    await writeFile(join(seed, "a.txt"), "a\n");
    await git(seed, "add -A");
    await git(seed, 'commit -q -m "base"');
    seedSha = await git(seed, "rev-parse HEAD");
    await git(root, `clone -q --bare "${seed}" "${origin}"`);
    for (const clone of [
      there,
      unfetched,
      fetched,
      diverged,
      forked,
      unconfigured,
      aside,
      narrow,
      failed,
    ]) {
      await git(root, `clone -q "${origin}" "${clone}"`);
    }
    // A local-only branch: no tracking ref exists for it.
    await git(unfetched, "branch solo");

    await writeFile(join(diverged, "local.txt"), "local\n");
    await git(diverged, "add -A");
    await git(diverged, 'commit -q -m "local work"');
    divergedTip = await git(diverged, "rev-parse HEAD");

    await git(there, "checkout -q -b feature");
    for (const name of ["b", "c"]) {
      await writeFile(join(there, `${name}.txt`), `${name}\n`);
      await git(there, "add -A");
      await git(there, `commit -q -m "${name}"`);
    }
    await git(there, "checkout -q main");
    await git(there, 'merge -q --no-ff -m "merge feature" feature');
    await git(there, "push -q origin main feature");
    await git(root, `clone -q --bare "${there}" "${upstream}"`);

    await git(fetched, "fetch -q origin");
    await git(fetched, `worktree add -q --detach "${fetchedWorktree}"`);
    await mkdir(join(fetched, "sub"));
    await git(diverged, "fetch -q origin");
    await git(diverged, `worktree add -q --detach "${divergedWorktree}"`);
    await git(divergedWorktree, "fetch -q origin");
    await git(root, `clone -q "${origin}" "${fresh}"`);

    for (const clone of [forked, unconfigured, aside]) {
      await git(clone, `remote add upstream "${upstream}"`);
      await git(clone, "fetch -q upstream");
      await git(clone, "branch -q --set-upstream-to=upstream/main main");
    }
    await git(unconfigured, "branch -q --unset-upstream main");
    // Another remote fetched from a linked worktree: that worktree's
    // FETCH_HEAD is newer than the main checkout's, but it names origin.
    await git(aside, `worktree add -q --detach "${asideWorktree}"`);
    await git(asideWorktree, "fetch -q origin");

    // Only `feature` is fetched: origin/main stays at the base commit.
    await git(narrow, "fetch -q origin feature");

    // The one fetch that moved origin/main is dated by its reflog entry; the
    // failed fetch after it rewrites FETCH_HEAD, empty, with a fresh mtime.
    await git(failed, "fetch -q origin", {
      GIT_COMMITTER_DATE: `@${REFLOGGED_AT / 1000} +0000`,
    });
    await git(failed, `remote add broken "${join(root, "missing.git")}"`);
    await git(failed, "fetch -q broken").then(
      () => {
        throw new Error("fetching a missing remote should fail");
      },
      () => undefined,
    );

    // Pin every FETCH_HEAD this suite reads to a known instant.
    const at = (ms: number) => new Date(ms);
    await utimes(join(fetched, ".git", "FETCH_HEAD"), at(FETCHED_AT), at(FETCHED_AT));
    await utimes(join(diverged, ".git", "FETCH_HEAD"), at(FETCHED_AT), at(FETCHED_AT));
    const worktreeGitDir = await git(divergedWorktree, "rev-parse --absolute-git-dir");
    await utimes(
      join(worktreeGitDir, "FETCH_HEAD"),
      at(WORKTREE_FETCHED_AT),
      at(WORKTREE_FETCHED_AT),
    );
    for (const clone of [forked, unconfigured, aside]) {
      await utimes(join(clone, ".git", "FETCH_HEAD"), at(FETCHED_AT), at(FETCHED_AT));
    }
  }, 120_000);

  beforeEach(() => {
    // An ambient override would change which ref every case resolves.
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("matches a fresh clone's tracking ref, with no fetch on record", async () => {
    // `git clone` writes no FETCH_HEAD and no reflog for the tracking ref, so
    // there is no fetch time to report, and none is invented.
    expect(await systemGit.compareWithTrackingRef(fresh, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 0,
      localOnly: 0,
      fetchedAt: null,
    });
  });

  it("reads the tracking ref as of the last fetch, and counts a merged PR once", async () => {
    // Origin moved, but nothing fetched it: the comparison must not either.
    expect(await systemGit.compareWithTrackingRef(unfetched, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 0,
      localOnly: 0,
      fetchedAt: null,
    });
    // Three new commits, one on the first-parent line: Lag's unit, not git's
    // raw count.
    expect(await systemGit.compareWithTrackingRef(fetched, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 1,
      localOnly: 0,
      fetchedAt: FETCHED_AT,
    });
  });

  it("counts local-only work too, so a diverged clone reports both sides", async () => {
    expect(await systemGit.compareWithTrackingRef(diverged, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 1,
      localOnly: 1,
      fetchedAt: WORKTREE_FETCHED_AT,
    });
  });

  it("counts from a pinned local tip, not from the branch as it stands now", async () => {
    // The diverged clone's main has moved on to its local commit; pinned to
    // the base commit a Lag walk might have read, the local-only work is not
    // there yet and origin's merge is the only difference.
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", { localSha: seedSha }),
    ).toMatchObject({ trackingRef: "origin/main", trackingOnly: 1, localOnly: 0 });
    // Pinned to the branch's own tip, the answer is the unpinned one.
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", { localSha: divergedTip }),
    ).toMatchObject({ trackingRef: "origin/main", trackingOnly: 1, localOnly: 1 });
  });

  it("measures a fork against its configured upstream, not its own origin", async () => {
    // origin/main is still the base commit here; upstream/main holds the
    // merge. The counts show which ref was read, and the label names it.
    expect(await systemGit.trackingRef(forked, "main")).toBe("upstream/main");
    expect(await systemGit.compareWithTrackingRef(forked, "main")).toEqual({
      trackingRef: "upstream/main",
      trackingOnly: 1,
      localOnly: 0,
      fetchedAt: FETCHED_AT,
    });
  });

  it("falls back to CODEWIKI_TRUNK_REMOTE, then origin, when no upstream is configured", async () => {
    expect(await systemGit.trackingRef(unconfigured, "main")).toBe("origin/main");
    expect(await systemGit.compareWithTrackingRef(unconfigured, "main")).toMatchObject({
      trackingRef: "origin/main",
      trackingOnly: 0,
    });

    vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
    expect(await systemGit.trackingRef(unconfigured, "main")).toBe("upstream/main");
    expect(await systemGit.compareWithTrackingRef(unconfigured, "main")).toMatchObject({
      trackingRef: "upstream/main",
      trackingOnly: 1,
    });
    // A configured upstream still outranks the override.
    vi.stubEnv(TRUNK_REMOTE_ENV, "origin");
    expect(await systemGit.trackingRef(forked, "main")).toBe("upstream/main");
    // An override naming a remote this clone lacks is skipped, not trusted.
    vi.stubEnv(TRUNK_REMOTE_ENV, "nowhere");
    expect(await systemGit.trackingRef(unconfigured, "main")).toBe("origin/main");
  });

  it("reads the fetch time from the common dir inside a linked worktree", async () => {
    // The worktree never fetched: its own git dir has no FETCH_HEAD, so the
    // per-worktree git-path finds nothing. The fetch the main checkout ran is
    // what moved the refs this worktree reads.
    const ownGitPath = await git(fetchedWorktree, "rev-parse --git-path FETCH_HEAD");
    expect(existsSync(resolve(fetchedWorktree, ownGitPath))).toBe(false);
    expect(await systemGit.lastFetchAt(fetchedWorktree, "origin/main")).toBe(FETCHED_AT);
    expect(await systemGit.compareWithTrackingRef(fetchedWorktree, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 1,
      localOnly: 0,
      fetchedAt: FETCHED_AT,
    });
  });

  it("counts a fetch run inside a linked worktree for every checkout of the clone", async () => {
    // Git wrote that fetch's FETCH_HEAD under `.git/worktrees/<name>/`, yet
    // the tracking ref it moved is shared, so the main checkout sees it too.
    expect(await systemGit.lastFetchAt(diverged, "origin/main")).toBe(WORKTREE_FETCHED_AT);
    expect(await systemGit.lastFetchAt(divergedWorktree, "origin/main")).toBe(
      WORKTREE_FETCHED_AT,
    );
  });

  it("resolves the common dir from a subdirectory, where rev-parse answers relatively", async () => {
    expect(await git(join(fetched, "sub"), "rev-parse --git-common-dir")).not.toMatch(
      /^[A-Za-z]:|^\//,
    );
    expect(await systemGit.lastFetchAt(join(fetched, "sub"), "origin/main")).toBe(FETCHED_AT);
  });

  it("does not date a stale tracking ref by a narrow fetch of another branch", async () => {
    // FETCH_HEAD was just rewritten, but it names only `feature`; origin/main
    // is still the base commit, and origin has moved past it. Dated by that
    // FETCH_HEAD, the strip would read "matches origin/main (as of fetch under
    // a minute ago)". Nothing ever moved origin/main here, so no time is known.
    expect(existsSync(join(narrow, ".git", "FETCH_HEAD"))).toBe(true);
    expect(await systemGit.lastFetchAt(narrow, "origin/main")).toBeNull();
    expect(await systemGit.compareWithTrackingRef(narrow, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 0,
      localOnly: 0,
      fetchedAt: null,
    });
  });

  it("does not date a tracking ref by a fetch of another remote", async () => {
    // The worktree's fetch of origin is the newest FETCH_HEAD in the clone,
    // yet main tracks upstream/main, which only the main checkout's fetch
    // dates.
    expect(await systemGit.lastFetchAt(aside, "upstream/main")).toBe(FETCHED_AT);
    expect(await systemGit.compareWithTrackingRef(aside, "main")).toMatchObject({
      trackingRef: "upstream/main",
      fetchedAt: FETCHED_AT,
    });
    // The same file does date origin/main, which that fetch did move.
    const origin = await systemGit.lastFetchAt(asideWorktree, "origin/main");
    expect(origin).toBeGreaterThanOrEqual(Math.floor(startedAt / 1000) * 1000);
  });

  it("ignores the empty FETCH_HEAD a failed fetch leaves behind", async () => {
    // Git truncates FETCH_HEAD before learning the remote is unreachable. The
    // ref's reflog still dates the last fetch that moved it.
    expect(statSync(join(failed, ".git", "FETCH_HEAD")).size).toBe(0);
    expect(await systemGit.lastFetchAt(failed, "origin/main")).toBe(REFLOGGED_AT);
    expect(await systemGit.compareWithTrackingRef(failed, "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 1,
      localOnly: 0,
      fetchedAt: REFLOGGED_AT,
    });
  });

  it("falls back to the tracking ref's reflog when no FETCH_HEAD exists", async () => {
    // `there` never fetched, but its push moved origin/main and logged it.
    const at = await systemGit.lastFetchAt(there, "origin/main");
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(Math.floor(startedAt / 1000) * 1000);
    expect(at!).toBeLessThanOrEqual(Date.now());
    // Without a ref to consult there is nothing left to date the fetch by.
    expect(await systemGit.lastFetchAt(there, null)).toBeNull();
    expect(await systemGit.lastFetchAt(plainDir, "origin/main")).toBeNull();
  });

  it("reports null for a pinned tip that is not a sha, or not in the repo", async () => {
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", {
        localSha: "--upload-pack=evil",
      }),
    ).toBeNull();
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", { localSha: "0".repeat(40) }),
    ).toBeNull();
  });

  it("reports null — not a match — when there is no tracking ref to compare", async () => {
    // A local-only branch, a repo with no remote, and no repo at all.
    expect(await systemGit.compareWithTrackingRef(unfetched, "solo")).toBeNull();
    expect(await systemGit.compareWithTrackingRef(seed, "main")).toBeNull();
    expect(await systemGit.compareWithTrackingRef(plainDir, "main")).toBeNull();
    expect(await systemGit.trackingRef(seed, "main")).toBeNull();
    // A hostile policy value never reaches git's argv, nor does a hostile
    // override: it is not a remote name, so it is never a candidate.
    expect(
      await systemGit.compareWithTrackingRef(unfetched, "--upload-pack=evil"),
    ).toBeNull();
    vi.stubEnv(TRUNK_REMOTE_ENV, "--upload-pack=evil");
    expect(await systemGit.trackingRef(unconfigured, "main")).toBe("origin/main");
  });
});

describe("createFakeGit tracking-ref comparison", () => {
  beforeEach(() => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("models no tracking ref unless the fixture declares one", async () => {
    expect(await createFakeGit().compareWithTrackingRef("/repo", "main")).toBeNull();
    expect(
      await createFakeGit({ headSha: "abc1234" }).compareWithTrackingRef("/repo", "main"),
    ).toBeNull();
    expect(await createFakeGit({ headSha: "abc1234" }).trackingRef("/repo", "main")).toBeNull();
  });

  it("chooses the configured upstream over origin", async () => {
    const fake = createFakeGit({
      headSha: "abc1234",
      trunk: {
        remoteRefs: ["origin/main", "upstream/main"],
        upstream: "upstream/main",
        tracking: { trackingOnly: 2, localOnly: 0 },
        fetchedAt: 1_000,
      },
    });

    expect(await fake.trackingRef("/repo", "main")).toBe("upstream/main");
    expect(await fake.compareWithTrackingRef("/repo", "main")).toEqual({
      trackingRef: "upstream/main",
      trackingOnly: 2,
      localOnly: 0,
      fetchedAt: 1_000,
    });
  });

  it("uses origin when no upstream is configured, and null when neither exists", async () => {
    const withOrigin = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: ["origin/main"] },
    });
    expect(await withOrigin.trackingRef("/repo", "main")).toBe("origin/main");

    // A configured upstream that was never fetched is not a ref to read.
    const neither = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: [], upstream: "upstream/main" },
    });
    expect(await neither.trackingRef("/repo", "main")).toBeNull();
    expect(await neither.compareWithTrackingRef("/repo", "main")).toBeNull();
  });

  it("takes CODEWIKI_TRUNK_REMOTE after the upstream and before origin", async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "canon");
    const refs = ["origin/main", "canon/main", "upstream/main"];

    const noUpstream = createFakeGit({ headSha: "abc1234", trunk: { remoteRefs: refs } });
    expect(await noUpstream.trackingRef("/repo", "main")).toBe("canon/main");

    const withUpstream = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: refs, upstream: "upstream/main" },
    });
    expect(await withUpstream.trackingRef("/repo", "main")).toBe("upstream/main");

    const missingRemote = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: ["origin/main"] },
    });
    expect(await missingRemote.trackingRef("/repo", "main")).toBe("origin/main");
  });

  it("answers for the trunk alone, as a local-only branch would have none", async () => {
    const fake = createFakeGit({
      headSha: "abc1234",
      trunk: {
        name: "develop",
        branches: ["develop", "feature"],
        remoteRefs: ["origin/develop"],
        tracking: { trackingOnly: 3, localOnly: 0 },
      },
    });

    expect(await fake.compareWithTrackingRef("/repo", "develop")).toEqual({
      trackingRef: "origin/develop",
      trackingOnly: 3,
      localOnly: 0,
      fetchedAt: null,
    });
    // The fixture declares counts, not history, so a pinned tip changes nothing.
    expect(
      await fake.compareWithTrackingRef("/repo", "develop", { localSha: "abc1234" }),
    ).toMatchObject({ trackingRef: "origin/develop", trackingOnly: 3, localOnly: 0 });
    expect(await fake.compareWithTrackingRef("/repo", "feature")).toBeNull();
  });
});

/**
 * Path fidelity. Under git's default `core.quotePath=true`, any path with a
 * byte ≥ 0x80 is printed octal-escaped inside double quotes — a string no
 * frontmatter Reference will ever equal, so a Page citing a Chinese-named file
 * would read "unchanged" forever and Lag would miss its commits. The fixture
 * pins `quotePath=true` so the test holds regardless of the developer's global
 * config, and adds a space in a path since `-z` parsing must not trim or split
 * on whitespace either.
 */
describe("systemGit path fidelity", () => {
  const cjk = "src/中文/模块.ts";
  const cjkRenamed = "src/中文/新模块.ts";
  const spaced = "docs/with space/note.md";
  let repo: string;
  let baseSha: string;

  beforeAll(async () => {
    repo = await realpath(await mkdtemp(join(tmpdir(), "codewiki-git-utf8-")));
    await git(repo, "init -q -b main");
    await git(repo, "config core.quotePath true");
    await mkdir(join(repo, "src/中文"), { recursive: true });
    await mkdir(join(repo, "docs/with space"), { recursive: true });
    // Enough distinct lines that a later rename clears --find-renames'
    // similarity threshold even with one line changed.
    const body = Array.from({ length: 10 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    await writeFile(join(repo, cjk), `${body}\n`);
    await writeFile(join(repo, spaced), "# note\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "base"');
    baseSha = await git(repo, "rev-parse --short HEAD");

    await rename(join(repo, cjk), join(repo, cjkRenamed));
    await writeFile(join(repo, cjkRenamed), `${body}\nexport const extra = 1;\n`);
    await writeFile(join(repo, spaced), "# note (edited)\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "rename + edit"');

    // Unstaged edit, so dirty listings have a non-ASCII path to report too.
    await writeFile(join(repo, cjkRenamed), `${body}\nexport const extra = 2;\n`);
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("the fixture really quotes: plain `git diff --name-only` mangles the path", async () => {
    const raw = await git(repo, `diff --name-only ${baseSha}`);
    expect(raw).not.toContain(cjkRenamed);
    expect(raw).toMatch(/"src\/\\\d{3}/);
  });

  it("listFiles returns the raw relative path", async () => {
    const tracked = await systemGit.listFiles(repo);
    expect(tracked).toContain(cjkRenamed);
    expect(tracked).toContain(spaced);
    expect(await systemGit.listFiles(repo, { untracked: true })).toContain(cjkRenamed);
  });

  it("changedFilesSince and dirtyFiles return the raw relative path", async () => {
    // Rename detection is on by default, so `--name-only` reports the rename
    // under its new path only — the same shape the base fixture asserts.
    const changed = await systemGit.changedFilesSince(repo, baseSha);
    expect(changed).toEqual(new Set([cjkRenamed, spaced]));
    expect(await systemGit.dirtyFiles(repo)).toEqual([cjkRenamed]);
  });

  it("renamedFilesSince maps raw old → new paths", async () => {
    const renames = await systemGit.renamedFilesSince(repo, baseSha);
    expect(renames?.get(cjk)).toBe(cjkRenamed);
  });

  it("listFilesWithShas keys by the raw path and still sees divergence", async () => {
    const shas = await systemGit.listFilesWithShas(repo);
    expect(shas?.get(spaced)).toBe(await git(repo, `rev-parse ":${spaced}"`));
    expect(shas?.has(cjkRenamed)).toBe(true);
    expect(shas?.get(cjkRenamed)).toBeNull();
  });

  it("firstParentHistory reports raw touched paths", async () => {
    const history = await systemGit.firstParentHistory(repo, "main");
    expect(history).toHaveLength(2);
    expect(history?.[0].files).toEqual(
      expect.arrayContaining([cjk, cjkRenamed, spaced]),
    );
    expect(history?.[1].files).toEqual(expect.arrayContaining([cjk, spaced]));
    for (const commit of history ?? []) {
      for (const file of commit.files) expect(file).not.toMatch(/^"|\\\d{3}/);
    }
  });
});

describe("isBranchName", () => {
  it("accepts ordinary branch names", () => {
    for (const name of ["main", "master", "develop", "release/2.1", "feat_x-1.0"]) {
      expect(isBranchName(name)).toBe(true);
    }
  });

  it("rejects anything that could confuse git's own option parsing", () => {
    for (const name of ["-x", "--upload-pack=evil", "a..b", "a@{0}", "x/", "", "x.lock"]) {
      expect(isBranchName(name)).toBe(false);
    }
  });
});

/**
 * A FETCH_HEAD line is matched against the remote's URL as git records it, so
 * the shortening has to be git's own: a mismatch reads every fetch as "of
 * something else" and falls back to the reflog.
 */
describe("fetchHeadUrl", () => {
  it("strips trailing slashes and one .git suffix, as git fetch does", () => {
    expect(fetchHeadUrl("https://github.com/acme/app.git")).toBe("https://github.com/acme/app");
    expect(fetchHeadUrl("https://github.com/acme/app.git/")).toBe("https://github.com/acme/app");
    expect(fetchHeadUrl("https://github.com/acme/app//")).toBe("https://github.com/acme/app");
    expect(fetchHeadUrl("C:/work/origin.git")).toBe("C:/work/origin");
    expect(fetchHeadUrl("../origin.git")).toBe("../origin");
    // Only one suffix, and never the whole name.
    expect(fetchHeadUrl("/srv/app.git.git")).toBe("/srv/app.git");
    expect(fetchHeadUrl(".git")).toBe(".git");
  });

  it("drops credentials the way git does before recording a URL", () => {
    expect(fetchHeadUrl("https://x-access-token:secret@github.com/acme/app.git")).toBe(
      "https://github.com/acme/app",
    );
    expect(fetchHeadUrl("ssh://git@github.com/acme/app.git")).toBe("ssh://github.com/acme/app");
    expect(fetchHeadUrl("git@github.com:acme/app.git")).toBe("github.com:acme/app");
    // An `@` inside a local path, or past the host, is not user-info.
    expect(fetchHeadUrl("/home/me@host/app.git")).toBe("/home/me@host/app");
    expect(fetchHeadUrl("C:\\me@host\\app.git")).toBe("C:\\me@host\\app");
    expect(fetchHeadUrl("https://host/a@b/app.git")).toBe("https://host/a@b/app");
  });
});
