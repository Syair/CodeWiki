import { exec as execCb, execFile as execFileCb } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hermeticScratch, scratchGit, type HermeticScratch } from "@/test/scratch-clones";
import { _resetGitVersionMemoForTests, createSystemGit, DIFF_MERGES_FLOOR, entryPathspec, fetchHeadUrl, gitAtLeast, GIT_HISTORY_TIMEOUT_ENV, historyTimeoutMs, indexFirstParentLine, isBranchName, LAZY_FETCH_GUARD_FLOOR, mainCheckoutOf, parseGitVersion, runGit, systemGit, TRUNK_REMOTE_ENV, UNRECORDED_PARTIAL_FILTER, type GitAnswer, type GitPort } from "./git";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";

const exec = promisify(execCb);
const execFile = promisify(execFileCb);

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
 * Git without a shell, for arguments a shell would mangle: cmd.exe reads
 * `%(refname)` and `%x1f` as variables.
 */
async function gitArgs(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile(
    "git",
    [
      "-c", "user.email=test@codewiki",
      "-c", "user.name=codewiki-test",
      "-c", "commit.gpgsign=false",
      ...args,
    ],
    { cwd },
  );
  return stdout;
}

/**
 * For a hook that builds a fixture repository: a dozen or more git spawns in
 * sequence, each through a shell, which a loaded Windows runner can stretch
 * past vitest's default 10s hook timeout.
 */
const FIXTURE_HOOK_MS = 60_000;

/** The value of an answer the test expects git to have given. */
function valueOf<T>(answer: GitAnswer<T>): T {
  if (!answer.ok) throw new Error(`expected an answer, got ${answer.cause}`);
  return answer.value;
}

const FAILED = { ok: false, cause: "git-failed" } as const;
const TIMED_OUT = { ok: false, cause: "git-timed-out" } as const;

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
  dir = await scratchDir("codewiki-git-");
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

  plainDir = await scratchDir("codewiki-git-plain-");
}, FIXTURE_HOOK_MS);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(plainDir, { recursive: true, force: true });
});

/**
 * The one runner. What it must get right is what no caller can check for
 * itself: which of three failures happened, and that no spawn may fetch.
 */
describe("runGit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("tells an exit, a timeout and a spawn failure apart", async () => {
    expect(await runGit(plainDir, ["version"])).toMatchObject({ ok: true });
    expect(await runGit(plainDir, ["rev-parse", "HEAD"])).toMatchObject({
      ok: false,
      kind: "exit",
      code: 128,
      stderr: expect.stringContaining("not a git repository"),
    });
    // `hash-object --stdin` reads until EOF, and nothing closes its stdin: it
    // runs until the deadline kills it.
    expect(
      await runGit(plainDir, ["hash-object", "--stdin"], { timeoutMs: 200 }),
    ).toMatchObject({ ok: false, kind: "timeout" });
    // A working directory that does not exist: git never starts.
    expect(await runGit(join(plainDir, "missing"), ["version"])).toMatchObject({
      ok: false,
      kind: "spawn",
      code: "ENOENT",
    });
  });

  it("files output that outgrows the buffer with timeouts, never as a spawn failure", async () => {
    // An unbounded rev-list on a large enough repository overflows the same
    // way; that must read as too large to answer, never as "not there".
    expect(await runGit(plainDir, ["version"], { maxBuffer: 1 })).toMatchObject({
      ok: false,
      kind: "timeout",
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });

  it("sets GIT_NO_LAZY_FETCH on every spawn, merged into the environment rather than replacing it", async () => {
    // The ambient value would permit a lazy fetch; the runner's wins. Any other
    // variable, a PATH or a harness's GIT_CONFIG_GLOBAL, reaches git unchanged.
    vi.stubEnv("GIT_NO_LAZY_FETCH", "0");
    vi.stubEnv("CODEWIKI_SPAWN_PROBE", "kept");
    const echoed = await runGit(plainDir, [
      "-c",
      'alias.probe=!echo "$GIT_NO_LAZY_FETCH:$CODEWIKI_SPAWN_PROBE"',
      "probe",
    ]);

    expect(echoed).toEqual({ ok: true, stdout: "1:kept\n" });
    // This process's own environment is left as it was.
    expect(process.env.GIT_NO_LAZY_FETCH).toBe("0");
  });
});

describe("git version", () => {
  it("parses the version out of every vendor's spelling", () => {
    expect(parseGitVersion("git version 2.39.2.windows.1\n")).toMatchObject({
      major: 2,
      minor: 39,
      patch: 2,
    });
    expect(parseGitVersion("git version 2.43.0")).toMatchObject({ major: 2, minor: 43, patch: 0 });
    expect(parseGitVersion("2.43.0")).toMatchObject({ major: 2, minor: 43, patch: 0 });
    expect(parseGitVersion("git version 2.39.3 (Apple Git-146)")).toMatchObject({
      major: 2,
      minor: 39,
      patch: 3,
    });
    expect(parseGitVersion("git version 2.45")).toMatchObject({ major: 2, minor: 45, patch: 0 });
    expect(parseGitVersion("")).toBeNull();
    expect(parseGitVersion("hub version 2.14.2")).toBeNull();
  });

  it("compares against the floors, and never lets an unknown version pass one", () => {
    const v = (text: string) => parseGitVersion(text);

    expect(gitAtLeast(v("2.30.9"), DIFF_MERGES_FLOOR)).toBe(false);
    expect(gitAtLeast(v("2.31.0"), DIFF_MERGES_FLOOR)).toBe(true);
    expect(gitAtLeast(v("git version 2.39.2.windows.1"), DIFF_MERGES_FLOOR)).toBe(true);
    expect(gitAtLeast(v("git version 2.39.2.windows.1"), LAZY_FETCH_GUARD_FLOOR)).toBe(false);
    // Every 2.44.x ignores GIT_NO_LAZY_FETCH; 2.45.0 is the first to honour it.
    expect(gitAtLeast(v("2.44.0"), LAZY_FETCH_GUARD_FLOOR)).toBe(false);
    expect(gitAtLeast(v("git version 2.44.3"), LAZY_FETCH_GUARD_FLOOR)).toBe(false);
    expect(gitAtLeast(v("2.45.0"), LAZY_FETCH_GUARD_FLOOR)).toBe(true);
    expect(gitAtLeast(v("3.0.0"), LAZY_FETCH_GUARD_FLOOR)).toBe(true);
    expect(gitAtLeast(null, DIFF_MERGES_FLOOR)).toBe(false);
  });

  describe("the process-wide probe", () => {
    beforeEach(() => {
      _resetGitVersionMemoForTests();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      _resetGitVersionMemoForTests();
    });

    it("reads the binary's version once per process", async () => {
      const first = await systemGit.gitVersion();

      expect(first).toEqual(parseGitVersion(await gitArgs(plainDir, "version")));
      expect(await systemGit.gitVersion()).toBe(first);
    });

    it("does not remember a failed probe", async () => {
      // No git on the search path: the spawn fails, and the version is unknown
      // for this call only.
      vi.stubEnv("PATH", "");
      expect(await systemGit.gitVersion()).toBeNull();

      vi.unstubAllEnvs();
      expect(await systemGit.gitVersion()).toEqual(
        parseGitVersion(await gitArgs(plainDir, "version")),
      );
    });
  });
});

describe("systemGit", () => {
  it("headSha returns the short sha, unanswered outside a repo", async () => {
    expect(valueOf(await systemGit.headSha(dir))).toMatch(/^[0-9a-f]{7,}$/);
    expect(await systemGit.headSha(plainDir)).toEqual(FAILED);
  });

  it("changedFilesSince sees committed and uncommitted changes as posix paths", async () => {
    const answer = await systemGit.changedFilesSince(dir, baseSha);
    if (!answer.ok) throw new Error(`changedFilesSince: ${answer.cause}`);
    const changed = answer.value;
    expect(changed).toContain("src/login.ts");
    expect(changed).toContain("src/helpers.ts");
    expect(changed).toContain("README.md"); // uncommitted working-tree edit
    // `--no-renames`: the rename's old path is listed too, which is the path a
    // Page written before it still cites, and no blob is read to pair them.
    expect(changed).toContain("src/util.ts");
  });

  it("changedFilesSince answers git-failed for an unknown baseline", async () => {
    expect(await systemGit.changedFilesSince(dir, "deadbeef")).toEqual({ ok: false, cause: "git-failed" });
  });

  it("renamedFilesSince maps old → new path", async () => {
    const renames = valueOf(await systemGit.renamedFilesSince(dir, baseSha));
    expect(renames.get("src/util.ts")).toBe("src/helpers.ts");
  });

  it("showFileAtSha recovers historical contents, and cannot answer for an absent file", async () => {
    expect(await systemGit.showFileAtSha(dir, baseSha, "src/login.ts")).toEqual({
      ok: true,
      value: "export const login = 1;\n",
    });
    expect(await systemGit.showFileAtSha(dir, baseSha, "src/helpers.ts")).toEqual(FAILED);
  });

  it("resolveCommit names a commit, tells an unknown name apart, and refuses an option", async () => {
    expect(await systemGit.resolveCommit(dir, "HEAD")).toEqual({
      ok: true,
      value: await git(dir, "rev-parse HEAD"),
    });
    expect(await systemGit.resolveCommit(dir, baseSha)).toEqual({ ok: true, value: baseFullSha });
    expect(await systemGit.resolveCommit(dir, "no-such-branch")).toEqual({ ok: true, value: null });
    expect(await systemGit.resolveCommit(dir, "--output=x")).toEqual(FAILED);
    expect(await systemGit.resolveCommit(plainDir, "HEAD")).toEqual(FAILED);
  });

  it("changesBetween lists each file by status, renames paired", async () => {
    const head = await git(dir, "rev-parse HEAD");
    const changes = valueOf(await systemGit.changesBetween(dir, baseSha, head));
    expect(changes).toContainEqual({ status: "renamed", path: "src/helpers.ts", oldPath: "src/util.ts" });
    expect(changes).toContainEqual({ status: "modified", path: "src/login.ts" });
    expect(await systemGit.changesBetween(dir, "HEAD~1", head)).toEqual(FAILED);
  });

  it("accepts a full-length sha, not just the abbreviation", async () => {
    expect(await systemGit.changedFilesSince(dir, baseFullSha)).toMatchObject({
      ok: true,
      value: expect.any(Set),
    });
    const answer = await systemGit.changedFilesSince(dir, baseFullSha);
    expect(answer.ok && answer.value.has("src/login.ts")).toBe(true);
  });

  it("rejects a sha that is not a sha before it becomes argv", async () => {
    // `--output=<path>` is a real `git diff` option: reaching argv, it exits 0
    // having truncated <path>. Frontmatter shas come from the scanned repo, so
    // the shape check is the boundary — every call degrades to the usual null.
    const victim = join(dir, "INJECTED.txt");
    const payload = `--output=${victim}`;

    expect(await systemGit.changedFilesSince(dir, payload)).toEqual({ ok: false, cause: "git-failed" });
    expect(await systemGit.renamedFilesSince(dir, payload)).toEqual(FAILED);
    expect(await systemGit.showFileAtSha(dir, payload, "src/login.ts")).toEqual(FAILED);
    expect(await systemGit.changesBetween(dir, payload, baseSha)).toEqual(FAILED);
    expect(existsSync(victim)).toBe(false);

    // Neighbouring shapes: an upstream-ref, a pathspec, and an empty value.
    for (const bad of ["HEAD", "-", "", "../etc", "abc", "dead beef", "abcdefg;"]) {
      expect(await systemGit.changedFilesSince(dir, bad)).toEqual({ ok: false, cause: "git-failed" });
    }
  });

  it("listFiles lists tracked files; untracked included only on request", async () => {
    const tracked = await systemGit.listFiles(dir);
    expect(tracked.ok && tracked.value).toContain("src/helpers.ts");
    expect(tracked.ok && tracked.value).not.toContain("scratch.txt");
    const all = await systemGit.listFiles(dir, { untracked: true });
    expect(all.ok && all.value).toContain("scratch.txt");
    expect(await systemGit.listFiles(plainDir)).toEqual({ ok: false, cause: "git-failed" });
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

  it("dirtyFiles lists both sides of a staged rename, whatever diff.renames says", async () => {
    // Paired, a rename prints only its new path: check_drift's dirty default
    // would miss the Pages citing the old one, and a file moved into an
    // in-repo wiki dir would drop out of the Revalidation's clean check.
    const repo = await scratchDir("codewiki-git-mv-");
    try {
      await git(repo, "init -q");
      await mkdir(join(repo, "src"), { recursive: true });
      await writeFile(join(repo, "src/old.ts"), "export const moved = 1;\n");
      await git(repo, "add -A");
      await git(repo, 'commit -q -m "base"');
      await git(repo, "mv src/old.ts src/new.ts");
      for (const renames of ["true", "false", "copies"]) {
        await git(repo, `config diff.renames ${renames}`);
        expect(valueOf(await systemGit.dirtyFiles(repo)).sort(), renames).toEqual(["src/new.ts", "src/old.ts"]);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, FIXTURE_HOOK_MS);
});

/**
 * The Trunk seam (ADR-0040). Its whole value is a distinction ordinary
 * ancestry cannot make, so this fixture builds the shape that separates them:
 * a side branch merged back into the trunk. Its commit *is* an ancestor of the
 * trunk tip, and holds no position in the first-parent order Lag counts.
 */
describe("systemGit trunk operations", () => {
  let repo: string;
  let baseFull: string;
  let mainTip: string;
  let mainFull: string;
  let mergedTip: string;
  let mergedFull: string;

  beforeAll(async () => {
    repo = await scratchDir("codewiki-trunk-");
    await git(repo, "init -q -b main");
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "base"');
    baseFull = await git(repo, "rev-parse HEAD");

    await git(repo, "checkout -q -b feature");
    await writeFile(join(repo, "b.txt"), "b\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "side"');

    await git(repo, "checkout -q main");
    await writeFile(join(repo, "c.txt"), "c\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "trunk work"');
    mainTip = await git(repo, "rev-parse --short HEAD");
    mainFull = await git(repo, "rev-parse HEAD");

    await git(repo, 'merge -q --no-ff -m "merge feature" feature');
    mergedTip = await git(repo, "rev-parse --short HEAD");
    mergedFull = await git(repo, "rev-parse HEAD");
  }, FIXTURE_HOOK_MS);

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the checked-out branch, and names a detached HEAD as such", async () => {
    expect(await systemGit.currentBranch(repo)).toEqual({ ok: true, value: "main" });
    await git(repo, `checkout -q --detach ${mainTip}`);
    expect(await systemGit.currentBranch(repo)).toEqual({ ok: true, value: "HEAD" });
    await git(repo, "checkout -q main");
    expect(await systemGit.currentBranch(plainDir)).toEqual(FAILED);
  });

  it("firstParentHistory walks only the trunk line, newest first, with touched files", async () => {
    const history = valueOf(await systemGit.firstParentHistory(repo, { tip: mergedFull }));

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

  it("firstParentHistory walks from the pinned tip, stating the merge diff rather than defaulting it", async () => {
    // Pinned to the commit before the merge, the walk reads that line though
    // main has moved past it: the tip read earlier in a request is the one
    // walked, whatever the ref says by the time the walk runs.
    const pinned = valueOf(await systemGit.firstParentHistory(repo, { tip: mainFull }));
    expect(pinned.map((commit) => commit.sha)).toEqual([mainFull, baseFull]);

    // The argv git saw, from its own trace.
    const trace = join(plainDir, "trace.txt");
    vi.stubEnv("GIT_TRACE", trace.replace(/\\/g, "/"));
    await systemGit.firstParentHistory(repo, { tip: mergedFull });
    vi.unstubAllEnvs();
    const walked = readFileSync(trace, "utf8");
    await rm(trace, { force: true });
    expect(walked).toContain("--diff-merges=first-parent");
    expect(walked).toContain(mergedFull);
    expect(walked).not.toContain("refs/heads/main");
  });

  it("firstParentHistory bounds the walk, and reports failure when git cannot answer", async () => {
    const bounded = valueOf(
      await systemGit.firstParentHistory(repo, { tip: mergedFull, limit: 2 }),
    );

    expect(bounded).toHaveLength(2);
    expect(await systemGit.firstParentHistory(repo, { tip: "0".repeat(40) })).toEqual(FAILED);
    // Only a full sha git printed may be walked: no abbreviation, no ref, and
    // no hostile value reaches git's argv.
    expect(await systemGit.firstParentHistory(repo, { tip: mergedTip })).toEqual(FAILED);
    expect(await systemGit.firstParentHistory(repo, { tip: "main" })).toEqual(FAILED);
    expect(
      await systemGit.firstParentHistory(repo, { tip: "--upload-pack=evil" }),
    ).toEqual(FAILED);
    expect(await systemGit.firstParentHistory(plainDir, { tip: mergedFull })).toEqual(FAILED);
  });

  it("resolves local branch existence and an unset origin/HEAD", async () => {
    expect(await systemGit.localBranchExists(repo, "main")).toEqual({ ok: true, value: true });
    expect(await systemGit.localBranchExists(repo, "feature")).toEqual({ ok: true, value: true });
    expect(await systemGit.localBranchExists(repo, "develop")).toEqual({ ok: true, value: false });
    // A hostile policy value never reaches git's argv.
    expect(await systemGit.localBranchExists(repo, "--upload-pack=evil")).toEqual({
      ok: true,
      value: false,
    });
    // No remote configured, so detection must fall through to its probes.
    expect(await systemGit.remoteDefaultBranch(repo, "origin")).toEqual({ ok: true, value: null });
    // Outside a repository neither is "no": git could not answer, and trunk
    // detection must not hand the trunk to the next candidate on it.
    expect(await systemGit.localBranchExists(plainDir, "main")).toEqual(FAILED);
    expect(await systemGit.remoteDefaultBranch(plainDir, "origin")).toEqual(FAILED);
  });
});

/**
 * The non-fetching primitives Evidence placement is built from (ADR-0059).
 *
 *   base ── trunk ── merge ── tip           main (checked out)
 *     └── side ───────┘                     feature
 *                               └── orphan  reachable from the reflog alone
 *
 * The index also stages a gitlink at vendor/lib, and `.gitignore` ignores
 * `ignored/`, which does not exist.
 */
describe("systemGit placement primitives", () => {
  let repo: string;
  let base: string;
  let side: string;
  let trunk: string;
  let merge: string;
  let tip: string;
  let orphan: string;

  beforeAll(async () => {
    repo = await scratchDir("codewiki-place-");
    await git(repo, "init -q -b main");
    // A contributor's global config could turn reflogs off, and the orphan
    // below exists only in one.
    await git(repo, "config core.logAllRefUpdates true");
    await writeFile(join(repo, ".gitignore"), "ignored/\n");
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "base"');
    base = await git(repo, "rev-parse HEAD");

    await git(repo, "checkout -q -b feature");
    await writeFile(join(repo, "b.txt"), "b\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "side"');
    side = await git(repo, "rev-parse HEAD");

    await git(repo, "checkout -q main");
    await writeFile(join(repo, "c.txt"), "c\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "trunk work"');
    trunk = await git(repo, "rev-parse HEAD");
    await git(repo, 'merge -q --no-ff -m "merge feature" feature');
    merge = await git(repo, "rev-parse HEAD");
    await writeFile(join(repo, "d.txt"), "d\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "tip"');
    tip = await git(repo, "rev-parse HEAD");

    await writeFile(join(repo, "e.txt"), "e\n");
    await git(repo, "add -A");
    await git(repo, 'commit -q -m "orphan"');
    orphan = await git(repo, "rev-parse HEAD");
    await git(repo, "reset -q --hard HEAD~1");

    await gitArgs(repo, "update-index", "--add", "--cacheinfo", `160000,${base},vendor/lib`);
    await mkdir(join(repo, "sub"));
  }, FIXTURE_HOOK_MS);

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("headFullSha reads the full HEAD, and fails outside a repo", async () => {
    expect(await systemGit.headFullSha(repo)).toEqual({ ok: true, value: tip });
    expect(await systemGit.headFullSha(plainDir)).toEqual(FAILED);
  });

  it("refsDigest moves with any ref, is stable while none moves, and fails outside a repo", async () => {
    const before = valueOf(await systemGit.refsDigest(repo));
    expect(valueOf(await systemGit.refsDigest(repo))).toBe(before);

    // A new branch is the case the sweep cache's reachability walk needs:
    // it can make a commit reachable without moving HEAD or any trunk ref.
    await git(repo, `update-ref refs/heads/scratch ${base}`);
    try {
      expect(valueOf(await systemGit.refsDigest(repo))).not.toBe(before);
    } finally {
      await git(repo, "update-ref -d refs/heads/scratch");
    }
    expect(valueOf(await systemGit.refsDigest(repo))).toBe(before);
    expect(await systemGit.refsDigest(plainDir)).toEqual(FAILED);
  });

  it("headReflogsStamp moves when HEAD moves, though no ref does, and is stable otherwise", async () => {
    const { commonDir } = valueOf(await systemGit.repoFacts(repo));
    const before = await systemGit.headReflogsStamp(commonDir);
    expect(await systemGit.headReflogsStamp(commonDir)).toBe(before);
    const refs = valueOf(await systemGit.refsDigest(repo));
    await git(repo, `checkout -q --detach ${base}`);
    try {
      expect(valueOf(await systemGit.refsDigest(repo))).toBe(refs);
      expect(await systemGit.headReflogsStamp(commonDir)).not.toBe(before);
    } finally {
      await git(repo, "checkout -q -");
    }
  });

  it("repoFacts resolves the common dir from a subdirectory and reads a full clone as full", async () => {
    const facts = valueOf(await systemGit.repoFacts(join(repo, "sub")));

    expect(realpathSync.native(facts.commonDir)).toBe(realpathSync.native(join(repo, ".git")));
    expect(realpathSync.native(facts.toplevel)).toBe(realpathSync.native(repo));
    expect(facts).toMatchObject({ shallow: false, shallowKey: "full" });
    expect(await systemGit.repoFacts(plainDir)).toEqual(FAILED);
  });

  it("showToplevel answers in git's spelling, equal to an 8.3 one only through realpath.native", async () => {
    // tmpdir() is itself an 8.3 spelling on Windows runners
    // (C:\Users\RUNNER~1\...), and git prints the long form with forward
    // slashes: the same directory, never the same string.
    const spelled = await scratchDir("codewiki-toplevel-");
    try {
      await git(spelled, "init -q");
      const top = valueOf(await systemGit.showToplevel(spelled));

      expect(realpathSync.native(top)).toBe(realpathSync.native(spelled));
      if (/~\d/.test(spelled)) expect(top).not.toBe(spelled.replace(/\\/g, "/"));
      expect(await systemGit.showToplevel(plainDir)).toEqual(FAILED);
    } finally {
      await rm(spelled, { recursive: true, force: true });
    }
  });

  it("isIgnored is a tri-state, and matches a directory that does not exist yet by its trailing slash", async () => {
    expect(existsSync(join(repo, "ignored"))).toBe(false);
    expect(await systemGit.isIgnored(repo, "ignored/")).toEqual({ ok: true, value: true });
    // Without the slash a `dir/` pattern cannot know the path is a directory.
    expect(await systemGit.isIgnored(repo, "ignored")).toEqual({ ok: true, value: false });
    expect(await systemGit.isIgnored(repo, "a.txt")).toEqual({ ok: true, value: false });
    // Outside the repository check-ignore exits 128: no answer, not "not ignored".
    expect(await systemGit.isIgnored(repo, "../elsewhere/")).toEqual(FAILED);
    expect(await systemGit.isIgnored(plainDir, "x/")).toEqual(FAILED);
  });

  it("gitlinksAmong names only the paths the index holds as gitlinks", async () => {
    expect(
      await systemGit.gitlinksAmong(repo, ["vendor", "vendor/lib", "a.txt", "missing"]),
    ).toEqual({ ok: true, value: ["vendor/lib"] });
    expect(await systemGit.gitlinksAmong(repo, [])).toEqual({ ok: true, value: [] });
    expect(await systemGit.gitlinksAmong(plainDir, ["x"])).toEqual(FAILED);
  });

  it("gitlinksAmong reads each path as one exact entry, whatever its name holds", async () => {
    // Windows' index refuses `*`, `?` and `\` in a path; `[` and `]` are fine.
    const names = ["vendor/lib2", "vendor/[abc]", "vendor/a", "vendor/b[0]"];
    if (process.platform !== "win32") names.push("vendor/x*y?", "vendor/back\\slash");
    for (const name of names) {
      await gitArgs(repo, "update-index", "--add", "--cacheinfo", `160000,${base},${name}`);
    }
    try {
      for (const name of names) {
        expect(await systemGit.gitlinksAmong(repo, [name])).toEqual({ ok: true, value: [name] });
      }
      // A prefix, or a name that would match as a class or a glob, is no entry.
      expect(
        await systemGit.gitlinksAmong(repo, ["vendor/li", "vendor/[ab", "vendor/b", "vendor/[a]"]),
      ).toEqual({ ok: true, value: [] });

      // An exported GIT_LITERAL_PATHSPECS would read the glob magic as a name.
      vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
      expect(await systemGit.gitlinksAmong(repo, ["vendor/lib", "vendor/[abc]"])).toEqual({
        ok: true,
        value: ["vendor/[abc]", "vendor/lib"],
      });
    } finally {
      vi.unstubAllEnvs();
      await gitArgs(repo, "update-index", "--force-remove", "--", ...names);
    }
  });

  it("entryPathspec selects the entry, never the tree beneath it", async () => {
    // `vendor` is a directory in the index: a plain pathspec lists all of it.
    expect(await gitArgs(repo, "ls-files", "--", "vendor")).toMatch(/^vendor\/lib\r?\n$/);
    expect(await gitArgs(repo, "ls-files", "--", entryPathspec("vendor"))).toBe("");
    expect(await gitArgs(repo, "ls-files", "--", entryPathspec("vendor/lib"))).toMatch(
      /^vendor\/lib\r?\n$/,
    );
    expect(entryPathspec("a[b]*?")).toBe(":(glob)a[[]b[]][*][?]*");
  });

  it("mergeBases lists the best common ancestors, none for unrelated history, and fails on 128", async () => {
    expect(await systemGit.mergeBases(repo, side, trunk)).toEqual({ ok: true, value: [base] });
    expect(await systemGit.mergeBases(repo, side, tip)).toEqual({ ok: true, value: [side] });
    expect(await systemGit.mergeBases(repo, orphan, tip)).toEqual({ ok: true, value: [tip] });

    // A root commit of its own shares no history: git's silent exit 1.
    const unrelated = (
      await gitArgs(repo, "commit-tree", `${base}^{tree}`, "-m", "unrelated")
    ).trim();
    expect(await systemGit.mergeBases(repo, unrelated, tip)).toEqual({ ok: true, value: [] });

    expect(await systemGit.mergeBases(repo, "0".repeat(40), tip)).toEqual(FAILED);
    expect(await systemGit.mergeBases(repo, side.slice(0, 7), tip)).toEqual(FAILED);
    expect(await systemGit.mergeBases(plainDir, side, tip)).toEqual(FAILED);
  });

  it("refTips reads existing refs exactly, and refuses anything not fully qualified", async () => {
    // As a pattern, `refs/heads/feat` also matches refs/heads/feat/x.
    await git(repo, "branch feat/x feature");
    try {
      const tips = valueOf(
        await systemGit.refTips(repo, [
          "refs/heads/main",
          "refs/heads/feature",
          "refs/heads/feat",
          "refs/heads/none",
        ]),
      );
      expect(tips).toEqual(new Map([["refs/heads/main", tip], ["refs/heads/feature", side]]));
    } finally {
      await git(repo, "branch -q -D feat/x");
    }
    expect(await systemGit.refTips(repo, ["main"])).toEqual(FAILED);
    expect(await systemGit.refTips(repo, ["--upload-pack=evil"])).toEqual(FAILED);
    expect(await systemGit.refTips(repo, [])).toEqual({ ok: true, value: new Map() });
  });

  it("firstParentLine matches exactly and by unique prefix, and holds no merged side commit", async () => {
    const line = valueOf(await systemGit.firstParentLine(repo, tip));

    expect(line.tip).toBe(tip);
    expect(line.commits).toEqual([tip, merge, trunk, base]);
    expect(line.lookup(tip)).toEqual({ kind: "member", full: tip, index: 0 });
    expect(line.lookup(trunk.slice(0, 7).toUpperCase())).toEqual({
      kind: "member",
      full: trunk,
      index: 2,
    });
    expect(line.lookup(side)).toEqual({ kind: "non-member" });
    expect(line.lookup(side.slice(0, 7))).toEqual({ kind: "non-member" });
    expect(line.lookup("--all")).toEqual({ kind: "non-member" });
    expect(await systemGit.firstParentLine(repo, tip.slice(0, 12))).toEqual(FAILED);
    expect(await systemGit.firstParentLine(repo, "0".repeat(40))).toEqual(FAILED);
  });

  it("reports a prefix two line commits share as ambiguous, never a guess", () => {
    const line = indexFirstParentLine([
      `abcd1${"0".repeat(35)}`,
      `abcd2${"0".repeat(35)}`,
      `ef01${"0".repeat(36)}`,
    ]);

    expect(line.lookup("abcd")).toEqual({ kind: "ambiguous" });
    expect(line.lookup("abcd2")).toEqual({
      kind: "member",
      full: `abcd2${"0".repeat(35)}`,
      index: 1,
    });
    expect(line.lookup("ef01")).toMatchObject({ kind: "member", index: 2 });
    expect(line.lookup("abce")).toEqual({ kind: "non-member" });
    expect(line.lookup("abc")).toEqual({ kind: "non-member" });
  });

  it("isAncestor answers exit 0 and 1, and fails on 128", async () => {
    expect(await systemGit.isAncestor(repo, side, tip)).toEqual({ ok: true, value: true });
    expect(await systemGit.isAncestor(repo, tip, side)).toEqual({ ok: true, value: false });
    expect(await systemGit.isAncestor(repo, "0".repeat(40), tip)).toEqual(FAILED);
    // Full shas only: an abbreviation is resolved by placement, not by git.
    expect(await systemGit.isAncestor(repo, side.slice(0, 7), tip)).toEqual(FAILED);
  });

  it("reachableCommits includes a commit only a reflog still names", async () => {
    const all = (await gitArgs(repo, "rev-list", "--all")).split(/\r?\n/).filter(Boolean);
    expect(all).not.toContain(orphan);

    const reachable = valueOf(await systemGit.reachableCommits(repo));
    expect(reachable.has(orphan)).toBe(true);
    expect([...reachable].sort()).toEqual([base, side, trunk, merge, tip, orphan].sort());
    expect(await systemGit.reachableCommits(plainDir)).toEqual(FAILED);
  });
});

/**
 * Partial-clone detection reads config alone, so it can never be the read
 * that fetches. Real `--filter` clones pin what git writes; hand-set keys pin
 * the shapes a clone can drift into.
 */
// Two cases clone or configure repositories of their own inside the `it`.
describe("systemGit partialCloneFilters", { timeout: 30_000 }, () => {
  let root: string;
  let server: string;

  beforeAll(async () => {
    root = await scratchDir("codewiki-partial-");
    const seed = join(root, "seed");
    await mkdir(seed);
    await git(seed, "init -q -b main");
    await writeFile(join(seed, "a.txt"), "a\n");
    await git(seed, "add -A");
    await git(seed, 'commit -q -m "base"');
    server = join(root, "server.git");
    await git(root, `clone -q --bare "${seed}" "${server}"`);
    await git(server, "config uploadpack.allowFilter true");
  }, 60_000);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads a full clone as having none", async () => {
    expect(await systemGit.partialCloneFilters(dir)).toEqual({ ok: true, value: [] });
    // A caller that has proved the repository reads the same, one spawn fewer.
    expect(await systemGit.partialCloneFilters(dir, { inRepository: true })).toEqual({
      ok: true,
      value: [],
    });
  });

  it("fails, never reads as a full clone, where git opens no repository", async () => {
    // Outside a repository `config --get-regexp` reads global config alone and
    // exits 1 as if no key matched.
    expect(await systemGit.partialCloneFilters(plainDir)).toEqual(FAILED);

    // A repository git refuses for dubious ownership is one `config` quietly
    // treats as absent. Hermetic, so no ambient safe.directory lets it through.
    const emptyGlobal = join(root, "empty-global-config");
    await writeFile(emptyGlobal, "");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", emptyGlobal);
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    expect(await systemGit.partialCloneFilters(dir)).toEqual(FAILED);
  });

  it("reads the filter a --filter clone records", async () => {
    const url = pathToFileURL(server).href;
    for (const filter of ["blob:none", "tree:0"]) {
      const clone = join(root, filter.replace(":", "-"));
      await gitArgs(root, "clone", "--quiet", `--filter=${filter}`, url, clone);
      expect(await systemGit.partialCloneFilters(clone)).toEqual({ ok: true, value: [filter] });
    }
  });

  it("reads a promisor that records no filter as unrecorded, and the pre-2.24 keys too", async () => {
    const repo = join(root, "hand-set");
    await mkdir(repo);
    await git(repo, "init -q");
    await git(repo, "config remote.origin.promisor true");
    await git(repo, "config remote.origin.partialclonefilter blob:limit=1m");
    await git(repo, "config remote.fork.promisor true");
    await git(repo, "config remote.off.promisor false");
    expect(await systemGit.partialCloneFilters(repo)).toEqual({
      ok: true,
      value: ["blob:limit=1m", UNRECORDED_PARTIAL_FILTER],
    });
    expect(await systemGit.partialCloneFilters(repo, { inRepository: true })).toEqual({
      ok: true,
      value: ["blob:limit=1m", UNRECORDED_PARTIAL_FILTER],
    });

    const legacy = join(root, "legacy");
    await mkdir(legacy);
    await git(legacy, "init -q");
    await git(legacy, "config extensions.partialclone old");
    await git(legacy, "config core.partialclonefilter tree:0");
    expect(await systemGit.partialCloneFilters(legacy)).toEqual({ ok: true, value: ["tree:0"] });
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
    root = await scratchDir("codewiki-origin-");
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
      // git 2.48+ creates <remote>/HEAD on fetch (remote.<name>.followRemoteHEAD
      // defaults to "create"); older git ignores the key and never creates it.
      // Pinning "never" gives every git version the same fixture: a remote
      // whose default branch is unknown.
      await git(clone, "-c remote.upstream.followRemoteHEAD=never fetch -q upstream");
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

  it("counts between both pinned tips, not the refs as they stand now", async () => {
    // origin/main holds the merge now; pinned to the base commit read before
    // that fetch, origin has nothing the local tip lacks.
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", {
        localSha: divergedTip,
        trackingSha: seedSha,
      }),
    ).toMatchObject({ trackingRef: "origin/main", trackingOnly: 0, localOnly: 1 });
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", {
        localSha: seedSha,
        trackingSha: seedSha,
      }),
    ).toMatchObject({ trackingOnly: 0, localOnly: 0 });
  });

  it("reads the fetch time through the port it was called on", async () => {
    const port: GitPort = { ...systemGit, lastFetchAt: async () => 42 };

    expect(await port.compareWithTrackingRef(fresh, "main")).toMatchObject({
      trackingRef: "origin/main",
      fetchedAt: 42,
    });
  });

  it("measures a fork against its configured upstream, not its own origin", async () => {
    // origin/main is still the base commit here; upstream/main holds the
    // merge. The counts show which ref was read, and the label names it.
    expect(await systemGit.trackingRef(forked, "main")).toEqual({
      ok: true,
      ref: "upstream/main",
    });
    expect(await systemGit.compareWithTrackingRef(forked, "main")).toEqual({
      trackingRef: "upstream/main",
      trackingOnly: 1,
      localOnly: 0,
      fetchedAt: FETCHED_AT,
    });
  });

  it("takes CODEWIKI_TRUNK_REMOTE first, then the upstream, then origin", async () => {
    expect(await systemGit.trackingRef(unconfigured, "main")).toEqual({
      ok: true,
      ref: "origin/main",
    });
    expect(await systemGit.compareWithTrackingRef(unconfigured, "main")).toMatchObject({
      trackingRef: "origin/main",
      trackingOnly: 0,
    });

    vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
    expect(await systemGit.trackingRef(unconfigured, "main")).toEqual({
      ok: true,
      ref: "upstream/main",
    });
    expect(await systemGit.compareWithTrackingRef(unconfigured, "main")).toMatchObject({
      trackingRef: "upstream/main",
      trackingOnly: 1,
    });
    // The override outranks a configured upstream: `forked` tracks
    // upstream/main, and the variable names origin, whose main has not moved.
    vi.stubEnv(TRUNK_REMOTE_ENV, "origin");
    expect(await systemGit.trackingRef(forked, "main")).toEqual({ ok: true, ref: "origin/main" });
    expect(await systemGit.compareWithTrackingRef(forked, "main")).toMatchObject({
      trackingRef: "origin/main",
      trackingOnly: 0,
      localOnly: 0,
    });
  });

  it("measures against a remote the port was created with, whatever the variable says", async () => {
    // A caller pinning its own remote (the bench's private anchor) needs no
    // process-wide variable, and one left set elsewhere does not reach it.
    vi.stubEnv(TRUNK_REMOTE_ENV, "nowhere");
    const pinned = createSystemGit({ trunkRemote: "upstream" });
    expect(pinned.trunkRemote()).toBe("upstream");
    expect(await pinned.trackingRef(unconfigured, "main")).toEqual({ ok: true, ref: "upstream/main" });
    expect(await pinned.compareWithTrackingRef(unconfigured, "main")).toMatchObject({
      trackingRef: "upstream/main",
      trackingOnly: 1,
    });
    expect(await systemGit.trackingRef(unconfigured, "main")).toMatchObject({ ok: false });
  });

  it("refuses an override naming a ref this clone lacks, rather than falling through", async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "nowhere");
    const resolution = await systemGit.trackingRef(unconfigured, "main");

    expect(resolution).toMatchObject({ ok: false });
    if (resolution.ok) return;
    expect(resolution.error).toContain(TRUNK_REMOTE_ENV);
    expect(resolution.error).toContain("refs/remotes/nowhere/main");
    // Nothing to compare against: never origin's ref in its place.
    expect(await systemGit.compareWithTrackingRef(unconfigured, "main")).toBeNull();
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
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", {
        trackingSha: "--upload-pack=evil",
      }),
    ).toBeNull();
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", { trackingSha: "0".repeat(40) }),
    ).toBeNull();
  });

  it("reports null for an abbreviated pin, which git would resolve against every object", async () => {
    // Both would resolve, uniquely, to the commits the full pins above name;
    // a pin is a tip read from placement's facts, and those are full.
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", {
        localSha: divergedTip.slice(0, 12),
      }),
    ).toBeNull();
    expect(
      await systemGit.compareWithTrackingRef(diverged, "main", {
        localSha: divergedTip,
        trackingSha: seedSha.slice(0, 7),
      }),
    ).toBeNull();
  });

  it("names no ref, and blames no setting, when git cannot answer the override's probe", async () => {
    // Outside a repository the probe fails with 128, which is not "this clone
    // has no refs/remotes/origin/main": the variable may be right.
    vi.stubEnv(TRUNK_REMOTE_ENV, "origin");
    expect(await systemGit.trackingRef(plainDir, "main")).toEqual({
      ok: true,
      ref: null,
      unanswered: "git-failed",
    });

    // Nor in a clone git refuses to open, where the named ref does exist.
    const emptyGlobal = join(root, "empty-global-config");
    await writeFile(emptyGlobal, "");
    vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
    expect(await systemGit.trackingRef(unconfigured, "main")).toEqual({
      ok: true,
      ref: "upstream/main",
    });
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", emptyGlobal);
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    // "Could not tell", which a stamp check must never read as "has none".
    expect(await systemGit.trackingRef(unconfigured, "main")).toEqual({
      ok: true,
      ref: null,
      unanswered: "git-failed",
    });
  });

  it("reports null — not a match — when there is no tracking ref to compare", async () => {
    // A local-only branch, a repo with no remote, and no repo at all.
    expect(await systemGit.compareWithTrackingRef(unfetched, "solo")).toBeNull();
    expect(await systemGit.compareWithTrackingRef(seed, "main")).toBeNull();
    expect(await systemGit.compareWithTrackingRef(plainDir, "main")).toBeNull();
    expect(await systemGit.trackingRef(seed, "main")).toEqual({ ok: true, ref: null });
    // A hostile policy value never reaches git's argv.
    expect(
      await systemGit.compareWithTrackingRef(unfetched, "--upload-pack=evil"),
    ).toBeNull();
  });

  it("refuses an override that is not a remote name, naming the variable", async () => {
    for (const hostile of ["--upload-pack=evil", "a..b", "up/stream"]) {
      vi.stubEnv(TRUNK_REMOTE_ENV, hostile);
      const resolution = await systemGit.trackingRef(unconfigured, "main");
      expect(resolution).toMatchObject({ ok: false });
      if (resolution.ok) continue;
      expect(resolution.error).toContain(TRUNK_REMOTE_ENV);
      expect(resolution.error).toContain("not a remote name");
    }
  });

  it("remoteDefaultBranch reads origin/HEAD exactly as the old origin probe did", async () => {
    const raw = await git(fresh, "symbolic-ref --short refs/remotes/origin/HEAD");
    expect(raw).toBe("origin/main");
    expect(await systemGit.remoteDefaultBranch(fresh, "origin")).toEqual({ ok: true, value: "main" });
    // `remote add` and a fetch with followRemoteHEAD=never set no <remote>/HEAD.
    expect(await systemGit.remoteDefaultBranch(forked, "upstream")).toEqual({
      ok: true,
      value: null,
    });
    expect(await systemGit.remoteDefaultBranch(fresh, "--upload-pack=evil")).toEqual({
      ok: true,
      value: null,
    });
    // No repository is git failing, never an unset HEAD.
    expect(await systemGit.remoteDefaultBranch(plainDir, "origin")).toEqual({
      ok: false,
      cause: "git-failed",
    });
  });
});

/**
 * The one proof a Missing-evidence confirmation accepts (ADR-0059:88, the
 * user's decision of 2026-09-25): the main checkout's FETCH_HEAD, naming the
 * Tracking ref's remote and branch at the tip the caller's placement judged,
 * which the ref still holds, written at or after the refusal's read time.
 * Every FETCH_HEAD mtime is set with utimes relative to READ_AT, so no case
 * depends on the clock or on the filesystem's time granularity.
 *
 *   seed ── origin.git ── fetched, aside, pushed, raced, main (+ its linked worktree)
 *        └─ upstream.git (another remote; fetched with followRemoteHEAD=never)
 *   pusher: a clone that moves origin/main on, so a later fetch has news.
 *
 * Every clone is made, and the code under test runs, under the hermetic
 * scratch config (`scratch-clones.ts`): FETCH_HEAD's contents and the
 * remote-tracking refs are what these assert, and a contributor's
 * `fetch.writeFetchHEAD=false`, a `clone.defaultRemoteName`, or a `GIT_DIR`
 * a git hook exported would otherwise change both.
 */
describe("systemGit fetchedSince", () => {
  const READ_AT = Date.UTC(2026, 8, 25, 12, 0, 0);
  const AFTER = new Date(READ_AT + 60_000);
  let root: string;
  let fetched: string;
  let aside: string;
  let pushed: string;
  let raced: string;
  let main: string;
  let linked: string;
  /** The seed's one commit: every clone's origin/main, and upstream/main. */
  let base: string;
  let movedTo: string;
  /** origin/main once `pushed` pushed: what the linked worktree's fetch brought. */
  let originTip: string;
  let scratch: HermeticScratch;

  const pin = async (path: string, at: Date = AFTER) => utimes(path, at, at);
  /** Git under the scratch config, its output trimmed. */
  const g = async (cwd: string, ...args: string[]) => (await scratchGit(cwd, ...args)).trim();

  beforeAll(async () => {
    scratch = await hermeticScratch();
    root = scratch.dir;
    const seed = join(root, "seed");
    const origin = join(root, "origin.git");
    const upstream = join(root, "upstream.git");
    const pusher = join(root, "pusher");
    fetched = join(root, "fetched");
    aside = join(root, "aside");
    pushed = join(root, "pushed");
    raced = join(root, "raced");
    main = join(root, "main");
    linked = join(root, "main-linked");

    await mkdir(seed);
    await g(seed, "init", "-q", "-b", "main");
    await writeFile(join(seed, "a.txt"), "a\n");
    await g(seed, "add", "-A");
    await g(seed, "commit", "-q", "-m", "base");
    base = await g(seed, "rev-parse", "HEAD");
    await g(root, "clone", "-q", "--bare", seed, origin);
    await g(root, "clone", "-q", "--bare", seed, upstream);
    for (const clone of [pusher, fetched, aside, pushed, raced, main]) {
      await g(root, "clone", "-q", origin, clone);
    }
    await g(main, "worktree", "add", "-q", "--detach", linked);

    // origin/main moves on after every clone was made.
    await writeFile(join(pusher, "b.txt"), "b\n");
    await g(pusher, "add", "-A");
    await g(pusher, "commit", "-q", "-m", "news");
    await g(pusher, "push", "-q", "origin", "main");
    movedTo = await g(pusher, "rev-parse", "HEAD");

    await g(fetched, "fetch", "-q", "origin");
    await pin(join(fetched, ".git", "FETCH_HEAD"));

    // origin first, then another remote: git rewrites FETCH_HEAD whole, and
    // the fetch left in it names only upstream. git 2.48+ would create
    // upstream/HEAD on fetch; pinning "never" gives every version one fixture.
    await g(aside, "fetch", "-q", "origin");
    await g(aside, "remote", "add", "upstream", upstream);
    await g(aside, "-c", "remote.upstream.followRemoteHEAD=never", "fetch", "-q", "upstream");
    await pin(join(aside, ".git", "FETCH_HEAD"));

    // A fetch, then a push of a local commit: the push moves origin/main
    // without fetching, so the FETCH_HEAD names the value before it.
    await g(pushed, "fetch", "-q", "origin");
    await g(pushed, "merge", "-q", "--ff-only", "origin/main");
    await writeFile(join(pushed, "c.txt"), "c\n");
    await g(pushed, "add", "-A");
    await g(pushed, "commit", "-q", "-m", "pushed");
    await g(pushed, "push", "-q", "origin", "main");
    originTip = await g(pushed, "rev-parse", "HEAD");
    await pin(join(pushed, ".git", "FETCH_HEAD"));

    // The fetch the main checkout will run later happens in its linked
    // worktree first: the shared ref moves, and the FETCH_HEAD lands in
    // `.git/worktrees/<name>/`.
    await g(linked, "fetch", "-q", "origin");
    const linkedGitDir = await g(linked, "rev-parse", "--absolute-git-dir");
    await pin(join(linkedGitDir, "FETCH_HEAD"));
  }, 120_000);

  beforeEach(() => {
    scratch.stubForCodeUnderTest();
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await scratch?.cleanup();
  });

  const YES = { ok: true, value: true };
  const NO = { ok: true, value: false };

  it("is true after a fetch of the Tracking ref in the main checkout, from any directory in it", async () => {
    expect(await systemGit.fetchedSince(fetched, "origin/main", READ_AT, { atSha: movedTo })).toEqual(
      YES,
    );
    await mkdir(join(fetched, "sub"), { recursive: true });
    expect(
      await systemGit.fetchedSince(join(fetched, "sub"), "origin/main", READ_AT, {
        atSha: movedTo.toUpperCase(),
      }),
    ).toEqual(YES);
  });

  it("is false when the read time is after the fetch", async () => {
    expect(
      await systemGit.fetchedSince(fetched, "origin/main", READ_AT + 120_000, { atSha: movedTo }),
    ).toEqual(NO);
  });

  it("is false for a fetch of another remote, which rewrote the file", async () => {
    expect(await systemGit.fetchedSince(aside, "origin/main", READ_AT, { atSha: movedTo })).toEqual(NO);
    // The file does record the fetch it holds.
    expect(await systemGit.fetchedSince(aside, "upstream/main", READ_AT, { atSha: base })).toEqual(YES);
  });

  it("is false for a push that moved only the ref", async () => {
    const content = readFileSync(join(pushed, ".git", "FETCH_HEAD"), "utf8");
    expect(content).toContain(movedTo);
    expect(await g(pushed, "rev-parse", "refs/remotes/origin/main")).toBe(originTip);
    // Neither the tip the push left nor the one the fetch recorded answers.
    for (const atSha of [originTip, movedTo]) {
      expect(await systemGit.fetchedSince(pushed, "origin/main", READ_AT, { atSha }), atSha).toEqual(NO);
    }
  });

  it("is false once the ref has moved off the tip the caller judged, though the fetch that moved it is recorded", async () => {
    // Placement judged origin/main at the clone's tip; then a fetch in the
    // main checkout (an autofetch, the human's own) brought news. The file
    // and the ref now agree with each other, and not with what was judged.
    expect(await g(raced, "rev-parse", "refs/remotes/origin/main")).toBe(base);
    await g(raced, "fetch", "-q", "origin");
    await pin(join(raced, ".git", "FETCH_HEAD"));
    expect(await g(raced, "rev-parse", "refs/remotes/origin/main")).toBe(originTip);

    expect(await systemGit.fetchedSince(raced, "origin/main", READ_AT, { atSha: base })).toEqual(NO);
    // The same fetch answers for the tip it brought, which a new placement reads.
    expect(await systemGit.fetchedSince(raced, "origin/main", READ_AT, { atSha: originTip })).toEqual(
      YES,
    );
    // Only a full sha names a tip.
    expect(
      await systemGit.fetchedSince(raced, "origin/main", READ_AT, { atSha: originTip.slice(0, 12) }),
    ).toEqual(NO);
  });

  it("is false for a fetch from a linked worktree although the shared ref moved, then true once the main checkout fetches", async () => {
    // The shared ref moved, and the label that dates it counts the worktree.
    expect(await g(main, "rev-parse", "refs/remotes/origin/main")).toBe(originTip);
    expect(existsSync(join(main, ".git", "FETCH_HEAD"))).toBe(false);
    expect(await systemGit.lastFetchAt(main, "origin/main")).toBe(AFTER.getTime());
    // A confirmation does not.
    for (const cwd of [main, linked]) {
      expect(await systemGit.fetchedSince(cwd, "origin/main", READ_AT, { atSha: originTip }), cwd).toEqual(
        NO,
      );
    }

    // The same fetch, run in the main checkout, counts from either directory.
    await g(main, "fetch", "-q", "origin");
    await pin(join(main, ".git", "FETCH_HEAD"));
    for (const cwd of [main, linked]) {
      expect(await systemGit.fetchedSince(cwd, "origin/main", READ_AT, { atSha: originTip }), cwd).toEqual(
        YES,
      );
    }
  });

  it("is false for a ref or remote the clone lacks, and unanswered outside a repository", async () => {
    const atSha = movedTo;
    expect(await systemGit.fetchedSince(fetched, "origin/nowhere", READ_AT, { atSha })).toEqual(NO);
    expect(await systemGit.fetchedSince(fetched, "nowhere/main", READ_AT, { atSha })).toEqual(NO);
    expect(await systemGit.fetchedSince(fetched, "--upload-pack=evil", READ_AT, { atSha })).toEqual(NO);
    expect(await systemGit.fetchedSince(plainDir, "origin/main", READ_AT, { atSha })).toEqual(FAILED);
  });
});

describe("mainCheckoutOf", () => {
  it("names the directory holding a .git common dir, in either spelling", () => {
    expect(mainCheckoutOf("/home/me/repo/.git")).toBe("/home/me/repo");
    expect(mainCheckoutOf("/home/me/repo/.git/")).toBe("/home/me/repo");
    expect(mainCheckoutOf("C:\\Users\\me\\repo\\.git")).toBe("C:\\Users\\me\\repo");
    expect(mainCheckoutOf("C:/Users/me/repo/.git")).toBe("C:/Users/me/repo");
  });

  it("names none for a bare repository or a separate git dir", () => {
    expect(mainCheckoutOf("/srv/repo.git")).toBeNull();
    expect(mainCheckoutOf("C:\\srv\\repo.git")).toBeNull();
    expect(mainCheckoutOf("/home/me/super/.git/modules/lib")).toBeNull();
    expect(mainCheckoutOf("")).toBeNull();
  });

  it("folds case only where the filesystem does", () => {
    const folds = process.platform === "win32" || process.platform === "darwin";
    expect(mainCheckoutOf("C:\\Repo\\.GIT")).toBe(folds ? "C:\\Repo" : null);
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
    expect(await createFakeGit({ headSha: "abc1234" }).trackingRef("/repo", "main")).toEqual({
      ok: true,
      ref: null,
    });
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

    expect(await fake.trackingRef("/repo", "main")).toEqual({ ok: true, ref: "upstream/main" });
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
    expect(await withOrigin.trackingRef("/repo", "main")).toEqual({ ok: true, ref: "origin/main" });

    // A configured upstream that was never fetched is not a ref to read.
    const neither = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: [], upstream: "upstream/main" },
    });
    expect(await neither.trackingRef("/repo", "main")).toEqual({ ok: true, ref: null });
    expect(await neither.compareWithTrackingRef("/repo", "main")).toBeNull();
  });

  it("takes CODEWIKI_TRUNK_REMOTE before the upstream, and never falls through from it", async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "canon");
    const refs = ["origin/main", "canon/main", "upstream/main"];

    const noUpstream = createFakeGit({ headSha: "abc1234", trunk: { remoteRefs: refs } });
    expect(await noUpstream.trackingRef("/repo", "main")).toEqual({ ok: true, ref: "canon/main" });

    const withUpstream = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: refs, upstream: "upstream/main" },
    });
    expect(await withUpstream.trackingRef("/repo", "main")).toEqual({
      ok: true,
      ref: "canon/main",
    });

    const missingRemote = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: ["origin/main"] },
    });
    const refused = await missingRemote.trackingRef("/repo", "main");
    expect(refused).toMatchObject({ ok: false });
    if (!refused.ok) expect(refused.error).toContain(TRUNK_REMOTE_ENV);
    expect(await missingRemote.compareWithTrackingRef("/repo", "main")).toBeNull();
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
    // The fixture declares counts, not history, so a pinned tip changes
    // nothing; but an abbreviated one is refused, as the real adapter does.
    expect(
      await fake.compareWithTrackingRef("/repo", "develop", { localSha: "abc1234".padEnd(40, "0") }),
    ).toMatchObject({ trackingRef: "origin/develop", trackingOnly: 3, localOnly: 0 });
    expect(
      await fake.compareWithTrackingRef("/repo", "develop", { localSha: "abc1234" }),
    ).toBeNull();
    expect(await fake.compareWithTrackingRef("/repo", "feature")).toBeNull();
  });

  it("dates only the ref it is asked about", async () => {
    const fake = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteRefs: ["origin/main"], fetchedAt: 1_000 },
    });

    expect(await fake.lastFetchAt("/repo", "origin/main")).toBe(1_000);
    expect(await fake.lastFetchAt("/repo", "upstream/main")).toBeNull();
    expect(await fake.lastFetchAt("/repo", null)).toBeNull();
    expect(await fake.lastFetchAt("/repo")).toBeNull();
  });
});

/**
 * The fake's commit graph. A graph declares history once, and every answer a
 * placement consumer reads is derived from it, so no fixture can model a line
 * that disagrees with its own ancestry.
 *
 *   r ── m1 ── m2 ── m3        refs/heads/main (HEAD); origin/main at m2
 *    └── s1 ───┘               refs/heads/feature; m2 merges it
 *                     └── orphan   reflog only
 *    └── u                     present, reachable from nothing
 */
describe("createFakeGit commit graph", () => {
  const sha = (seed: string) => seed.padEnd(40, "0");
  const r = sha("1");
  const m1 = sha("2");
  const m2 = sha("3");
  const m3 = sha("4");
  const s1 = sha("5");
  const orphan = sha("6");
  const u = sha("7");

  const graphFixture = (): FakeCommitGraph => ({
    commits: [
      { sha: r, committedAt: 1_000, files: ["a.ts"] },
      { sha: m1, parents: [r], committedAt: 2_000, files: ["b.ts"] },
      { sha: s1, parents: [r], committedAt: 2_500, files: ["c.ts"] },
      { sha: m2, parents: [m1, s1], committedAt: 3_000, files: ["c.ts"] },
      { sha: m3, parents: [m2], committedAt: 4_000, files: ["a.ts"] },
      { sha: orphan, parents: [m3], committedAt: 5_000 },
      { sha: u, parents: [r], committedAt: 6_000 },
    ],
    refs: {
      "refs/heads/main": m3,
      "refs/heads/feature": s1,
      "refs/remotes/origin/main": m2,
    },
    head: m3,
    reflogOnly: [orphan],
    upstream: "origin/main",
    gitVersion: "git version 2.45.0",
  });

  beforeEach(() => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("leaves every placement primitive unanswered without a graph", async () => {
    const flat = createFakeGit({ headSha: "abc1234", files: ["a.ts"] });

    for (const answer of [
      await flat.headFullSha("/repo"),
      await flat.repoFacts("/repo"),
      await flat.showToplevel("/repo"),
      await flat.partialCloneFilters("/repo"),
      await flat.isIgnored("/repo", ".codewiki/"),
      await flat.gitlinksAmong("/repo", [".codewiki"]),
      await flat.refTips("/repo", ["refs/heads/main"]),
      await flat.firstParentLine("/repo", m3),
      await flat.isAncestor("/repo", r, m3),
      await flat.mergeBases("/repo", r, m3),
      await flat.reachableCommits("/repo"),
      await flat.firstParentHistory("/repo", { tip: m3 }),
    ]) {
      expect(answer).toEqual(FAILED);
    }
    expect(await flat.gitVersion()).toBeNull();
  });

  it("names the Lag fixture's tip as the trunk's, and nothing else, without a graph", async () => {
    const history = [
      { sha: m3, committedAt: 4_000, files: ["a.ts"] },
      { sha: m2, committedAt: 3_000, files: ["c.ts"] },
    ];
    const flat = createFakeGit({ headSha: "4000000", trunkHistory: history });

    expect(await flat.refTips("/repo", ["refs/heads/main"])).toEqual({
      ok: true,
      value: new Map([["refs/heads/main", m3]]),
    });
    expect(await flat.refTips("/repo", ["refs/remotes/origin/main"])).toEqual(FAILED);
    expect(await flat.firstParentHistory("/repo", { tip: m3, limit: 1 })).toEqual({
      ok: true,
      value: [history[0]],
    });
    expect(await flat.firstParentHistory("/repo", { tip: m2 })).toEqual(FAILED);
  });

  it("derives lines, ancestry, reachability and refs from the one graph", async () => {
    const fake = createFakeGit({ graph: graphFixture() });

    expect(await fake.headSha("/repo")).toEqual({ ok: true, value: m3.slice(0, 7) });
    expect(await fake.headFullSha("/repo")).toEqual({ ok: true, value: m3 });
    const line = valueOf(await fake.firstParentLine("/repo", m3));
    expect(line.commits).toEqual([m3, m2, m1, r]);
    expect(line.lookup(s1)).toEqual({ kind: "non-member" });
    // Merged in, so an ancestor, though at no first-parent position.
    expect(await fake.isAncestor("/repo", s1, m3)).toEqual({ ok: true, value: true });
    expect(await fake.isAncestor("/repo", m3, m2)).toEqual({ ok: true, value: false });
    expect(await fake.isAncestor("/repo", sha("9"), m3)).toEqual(FAILED);
    // The best common ancestors only: r is common to m3 and s1, but under s1.
    expect(await fake.mergeBases("/repo", m3, s1)).toEqual({ ok: true, value: [s1] });
    expect(await fake.mergeBases("/repo", u, m1)).toEqual({ ok: true, value: [r] });
    expect(await fake.mergeBases("/repo", sha("9"), m3)).toEqual(FAILED);
    const reachable = valueOf(await fake.reachableCommits("/repo"));
    expect([...reachable].sort()).toEqual([r, m1, m2, m3, s1, orphan].sort());
    expect(await fake.refTips("/repo", ["refs/heads/main", "refs/heads/none"])).toEqual({
      ok: true,
      value: new Map([["refs/heads/main", m3]]),
    });
    expect(await fake.localBranchExists("/repo", "feature")).toEqual({ ok: true, value: true });
    expect(await fake.currentBranch("/repo")).toEqual({ ok: true, value: "main" });
    expect(await fake.gitVersion()).toMatchObject({ major: 2, minor: 45, patch: 0 });
  });

  it("agrees with itself: the Lag walk is the line, and the comparison counts on it", async () => {
    const fake = createFakeGit({ graph: graphFixture() });

    const history = valueOf(await fake.firstParentHistory("/repo", { tip: m3 }));
    expect(history.map((commit) => commit.sha)).toEqual([m3, m2, m1, r]);
    expect(history[1]).toEqual({ sha: m2, committedAt: 3_000, files: ["c.ts"] });
    expect(await fake.trackingRef("/repo", "main")).toEqual({ ok: true, ref: "origin/main" });
    expect(await fake.compareWithTrackingRef("/repo", "main")).toEqual({
      trackingRef: "origin/main",
      trackingOnly: 0,
      localOnly: 1,
      fetchedAt: null,
    });
    // Pinned to m1, origin's merge (one first-parent commit) is ahead.
    expect(
      await fake.compareWithTrackingRef("/repo", "main", { localSha: m1 }),
    ).toMatchObject({ trackingOnly: 1, localOnly: 0 });
    // A pin must be full, and held: an abbreviation is refused before any
    // lookup, and a commit the clone lacks is git's bad revision.
    expect(
      await fake.compareWithTrackingRef("/repo", "main", { localSha: m1.slice(0, 7) }),
    ).toBeNull();
    expect(
      await fake.compareWithTrackingRef("/repo", "main", { trackingSha: m2.slice(0, 7) }),
    ).toBeNull();
    expect(
      await fake.compareWithTrackingRef("/repo", "main", { trackingSha: sha("9") }),
    ).toBeNull();
  });

  it("refuses a graph that leaves out a parent, rather than walk around it", async () => {
    // m2's first parent is missing. Skipping it would walk s1 as m2's
    // first-parent line, where `rev-list --first-parent` dies on the gap.
    const gapped = graphFixture();
    gapped.commits = gapped.commits.filter((commit) => commit.sha !== m1);
    const fake = createFakeGit({ graph: gapped });

    await expect(fake.firstParentLine("/repo", m3)).rejects.toThrow(
      /names parent 2000.*shallow\.boundary/,
    );
    await expect(fake.reachableCommits("/repo")).rejects.toThrow(/does not hold/);

    // The same history cut at a declared boundary is a shallow clone.
    const shallow = createFakeGit({ graph: { ...gapped, shallow: { boundary: [m2] } } });
    expect(valueOf(await shallow.firstParentLine("/repo", m3)).commits).toEqual([m3, m2]);
  });

  it("re-reads the shallow boundary on every call, so deepening in place changes the key and the line", async () => {
    const graph = { ...graphFixture(), shallow: { boundary: [m2] } };
    const fake = createFakeGit({ graph });

    const before = valueOf(await fake.repoFacts("/repo"));
    expect(before.shallow).toBe(true);
    expect(valueOf(await fake.firstParentLine("/repo", m3)).commits).toEqual([m3, m2]);
    // Git reads a boundary commit as parentless, so nothing past it is an ancestor.
    expect(await fake.isAncestor("/repo", r, m3)).toEqual({ ok: true, value: false });

    graph.shallow.boundary = [m1];
    const deeper = valueOf(await fake.repoFacts("/repo"));
    expect(deeper.shallowKey).not.toBe(before.shallowKey);
    expect(valueOf(await fake.firstParentLine("/repo", m3)).commits).toEqual([m3, m2, m1]);

    graph.shallow.boundary = [];
    expect(valueOf(await fake.repoFacts("/repo"))).toMatchObject({
      shallow: false,
      shallowKey: "full",
    });
    expect(await fake.isAncestor("/repo", r, m3)).toEqual({ ok: true, value: true });
  });

  it("times out the methods the graph names", async () => {
    const fake = createFakeGit({
      graph: {
        ...graphFixture(),
        timeouts: ["firstParentLine", "reachableCommits", "headSha", "fetchedSince"],
      },
    });

    expect(await fake.firstParentLine("/repo", m3)).toEqual(TIMED_OUT);
    expect(await fake.reachableCommits("/repo")).toEqual(TIMED_OUT);
    expect(await fake.headSha("/repo")).toEqual(TIMED_OUT);
    expect(await fake.fetchedSince("/repo", "origin/main", 0, { atSha: m2 })).toEqual(TIMED_OUT);
    expect(await fake.isAncestor("/repo", r, m3)).toEqual({ ok: true, value: true });
  });

  it("answers fetchedSince from the main checkout's last fetch alone, as the real adapter does", async () => {
    const graph = graphFixture();
    const fake = createFakeGit({ graph });
    const NO = { ok: true, value: false };
    const YES = { ok: true, value: true };
    // origin/main is m2 in this graph, and the placement judged it there.
    const atM2 = { atSha: m2 };
    expect(await fake.fetchedSince("/repo", "origin/main", 0, atM2)).toEqual(NO);

    graph.fetchHeads = [{ ref: "origin/main", sha: m2, at: 5_000 }];
    expect(await fake.fetchedSince("/repo", "origin/main", 5_000, atM2)).toEqual(YES);
    expect(await fake.fetchedSince("/repo", "origin/main", 5_001, atM2)).toEqual(NO);
    expect(await fake.fetchedSince("/repo", "origin/nope", 0, atM2)).toEqual(NO);
    // Only a full sha names the tip judged.
    expect(await fake.fetchedSince("/repo", "origin/main", 0, { atSha: m2.slice(0, 12) })).toEqual(NO);

    // A linked worktree's fetch, however recent, never counts.
    graph.fetchHeads.push({ ref: "origin/main", sha: m2, at: 9_000, worktree: "wt" });
    expect(await fake.fetchedSince("/repo", "origin/main", 6_000, atM2)).toEqual(NO);

    // A later fetch of another remote rewrites the main checkout's file.
    graph.fetchHeads.push({ ref: "upstream/main", sha: m2, at: 7_000 });
    expect(await fake.fetchedSince("/repo", "origin/main", 0, atM2)).toEqual(NO);

    // A fetch recorded at a sha the ref no longer holds dates nothing.
    graph.fetchHeads = [{ ref: "origin/main", sha: m1, at: 8_000 }];
    expect(await fake.fetchedSince("/repo", "origin/main", 0, atM2)).toEqual(NO);

    // A fetch that moved the ref since the tip was judged: file and ref agree
    // on m3, and neither describes m2.
    graph.refs["refs/remotes/origin/main"] = m3;
    graph.fetchHeads = [{ ref: "origin/main", sha: m3, at: 9_500 }];
    expect(await fake.fetchedSince("/repo", "origin/main", 0, atM2)).toEqual(NO);
    expect(await fake.fetchedSince("/repo", "origin/main", 0, { atSha: m3 })).toEqual(YES);

    expect(
      await createFakeGit({ headSha: "abc1234" }).fetchedSince("/repo", "origin/main", 0, atM2),
    ).toEqual(FAILED);
  });

  it("answers the deployment-shape questions only for a declared work tree", async () => {
    const top = resolve(tmpdir(), "codewiki-fake-tree");
    const fake = createFakeGit({
      graph: {
        ...graphFixture(),
        workTree: { toplevel: top, ignored: ["build/"], gitlinks: ["vendor/lib"] },
      },
    });

    const printed = top.replace(/\\/g, "/");
    expect(await fake.showToplevel(top)).toEqual({ ok: true, value: printed });
    expect(await fake.showToplevel(join(top, "a", "b"))).toEqual({ ok: true, value: printed });
    expect(await fake.showToplevel(resolve(top, "..", "elsewhere"))).toEqual(FAILED);
    expect(await fake.isIgnored(top, "build/")).toEqual({ ok: true, value: true });
    expect(await fake.isIgnored(top, ".codewiki/")).toEqual({ ok: true, value: false });
    expect(await fake.gitlinksAmong(top, ["vendor", "vendor/lib", "vendor/lib/x"])).toEqual({
      ok: true,
      value: ["vendor/lib"],
    });
    // Other remotes' HEADs are unset unless the trunk fixture names them.
    const remotes = createFakeGit({
      headSha: "abc1234",
      trunk: { remoteDefaults: { upstream: "develop" } },
    });
    expect(await remotes.remoteDefaultBranch("/repo", "upstream")).toEqual({
      ok: true,
      value: "develop",
    });
    expect(await remotes.remoteDefaultBranch("/repo", "fork")).toEqual({ ok: true, value: null });
    expect(await remotes.remoteDefaultBranch("/repo", "origin")).toEqual({ ok: true, value: "main" });
  });

  it("reports a prefix two line commits share as ambiguous", async () => {
    const a = `abcd1${"0".repeat(35)}`;
    const b = `abcd2${"0".repeat(35)}`;
    const fake = createFakeGit({
      graph: {
        commits: [{ sha: a }, { sha: b, parents: [a] }],
        refs: { "refs/heads/main": b },
        head: b,
      },
    });

    const line = valueOf(await fake.firstParentLine("/repo", b));
    expect(line.lookup("abcd")).toEqual({ kind: "ambiguous" });
    expect(line.lookup("abcd1")).toEqual({ kind: "member", full: a, index: 1 });
  });
});

/**
 * One scenario through both adapters. The graph is read out of a real clone,
 * and every placement primitive, the Lag walk and the Tracking-ref comparison
 * must answer through the fake as git does, so a test written against the
 * fake is a test of what git would say.
 *
 *   origin: base ── trunk ── merge        (feature merged --no-ff)
 *   work:   origin's main plus one unpushed commit, the feature branch, and an
 *           orphan commit reset away (reflog only)
 */
describe("fake-graph parity", () => {
  let root: string;
  let work: string;
  let graph: FakeCommitGraph;

  beforeAll(async () => {
    root = await scratchDir("codewiki-parity-");
    const seed = join(root, "seed");
    const origin = join(root, "origin.git");
    work = join(root, "work");
    await mkdir(seed);
    await git(seed, "init -q -b main");
    await writeFile(join(seed, "a.txt"), "a\n");
    await git(seed, "add -A");
    await git(seed, 'commit -q -m "base"');
    await git(root, `clone -q --bare "${seed}" "${origin}"`);
    await git(root, `clone -q "${origin}" "${work}"`);
    await git(work, "config core.logAllRefUpdates true");

    await git(work, "checkout -q -b feature");
    for (const name of ["b", "c"]) {
      await writeFile(join(work, `${name}.txt`), `${name}\n`);
      await git(work, "add -A");
      await git(work, `commit -q -m "${name}"`);
    }
    await git(work, "checkout -q main");
    await writeFile(join(work, "d.txt"), "d\n");
    await git(work, "add -A");
    await git(work, 'commit -q -m "trunk"');
    await git(work, 'merge -q --no-ff -m "merge feature" feature');
    await git(work, "push -q origin main");
    await writeFile(join(work, "e.txt"), "e\n");
    await git(work, "add -A");
    await git(work, 'commit -q -m "unpushed"');
    await writeFile(join(work, "f.txt"), "f\n");
    await git(work, "add -A");
    await git(work, 'commit -q -m "orphan"');
    await git(work, "reset -q --hard HEAD~1");

    // The graph, read back out of the clone.
    const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);
    const commits = lines(
      await gitArgs(work, "log", "--all", "--reflog", "--format=%H%x1f%P%x1f%ct"),
    ).map((line) => {
      const [sha, parents, seconds] = line.split("\u001f");
      return {
        sha,
        parents: parents ? parents.split(" ") : [],
        committedAt: Number(seconds) * 1000,
      };
    });
    const refs = Object.fromEntries(
      lines(await gitArgs(work, "for-each-ref", "--format=%(refname) %(objectname)")).map(
        (line) => line.split(" ") as [string, string],
      ),
    );
    const reachable = new Set(lines(await gitArgs(work, "rev-list", "--all")));
    const upstream = (
      await gitArgs(work, "for-each-ref", "--format=%(upstream:short)", "refs/heads/main")
    ).trim();
    graph = {
      commits,
      refs,
      head: (await gitArgs(work, "rev-parse", "HEAD")).trim(),
      reflogOnly: commits.map((c) => c.sha).filter((c) => !reachable.has(c)),
      upstream,
    };
  }, 60_000);

  beforeEach(() => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("answers every history question as git does", async () => {
    const fake = createFakeGit({ graph });
    const both = async <T,>(ask: (port: GitPort) => Promise<T>): Promise<[T, T]> => [
      await ask(systemGit),
      await ask(fake),
    ];
    const agree = async <T,>(ask: (port: GitPort) => Promise<T>): Promise<T> => {
      const [real, faked] = await both(ask);
      expect(faked).toEqual(real);
      return real;
    };

    expect(graph.reflogOnly).toHaveLength(1);
    const head = valueOf(await agree((port) => port.headFullSha(work)));
    const tips = valueOf(
      await agree((port) =>
        port.refTips(work, [
          "refs/heads/main",
          "refs/heads/feature",
          "refs/remotes/origin/main",
          "refs/heads/none",
        ]),
      ),
    );
    const originTip = tips.get("refs/remotes/origin/main")!;
    const featureTip = tips.get("refs/heads/feature")!;

    const [realLine, fakeLine] = await both((port) => port.firstParentLine(work, head));
    expect(valueOf(fakeLine).commits).toEqual(valueOf(realLine).commits);
    for (const value of [head, originTip.slice(0, 7), featureTip.slice(0, 9), "--all"]) {
      expect(valueOf(fakeLine).lookup(value)).toEqual(valueOf(realLine).lookup(value));
    }
    const [realOrigin, fakeOrigin] = await both((port) => port.firstParentLine(work, originTip));
    expect(valueOf(fakeOrigin).commits).toEqual(valueOf(realOrigin).commits);

    for (const [ancestor, descendant] of [
      [featureTip, head],
      [head, originTip],
      [originTip, head],
      [graph.reflogOnly![0], head],
    ]) {
      await agree((port) => port.isAncestor(work, ancestor, descendant));
    }
    // origin's tip is the merge: its first parent is the trunk commit the
    // feature branch forked beside, so their merge base is the root.
    const trunkCommit = graph.commits.find((commit) => commit.sha === originTip)!.parents![0];
    for (const [a, b] of [
      [featureTip, trunkCommit],
      [featureTip, head],
      [graph.reflogOnly![0], featureTip],
    ]) {
      await agree((port) => port.mergeBases(work, a, b));
    }
    const [realReach, fakeReach] = await both((port) => port.reachableCommits(work));
    expect([...valueOf(fakeReach)].sort()).toEqual([...valueOf(realReach)].sort());

    const [realWalk, fakeWalk] = await both((port) =>
      port.firstParentHistory(work, { tip: head }),
    );
    const shape = (answer: GitAnswer<{ sha: string; committedAt: number }[]>) =>
      valueOf(answer).map(({ sha, committedAt }) => ({ sha, committedAt }));
    expect(shape(fakeWalk)).toEqual(shape(realWalk));

    await agree((port) => port.trackingRef(work, "main"));
    const [realCompare, fakeCompare] = await both((port) =>
      port.compareWithTrackingRef(work, "main"),
    );
    expect(realCompare).toMatchObject({ trackingRef: "origin/main", trackingOnly: 0, localOnly: 1 });
    expect(fakeCompare).toMatchObject({
      trackingRef: realCompare?.trackingRef,
      trackingOnly: realCompare?.trackingOnly,
      localOnly: realCompare?.localOnly,
    });
    for (const branch of ["main", "feature", "none"]) {
      await agree((port) => port.localBranchExists(work, branch));
    }
    await agree((port) => port.refsDigest(work));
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
  let tipFull: string;

  beforeAll(async () => {
    repo = await scratchDir("codewiki-git-utf8-");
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
    tipFull = await git(repo, "rev-parse HEAD");

    // Unstaged edit, so dirty listings have a non-ASCII path to report too.
    await writeFile(join(repo, cjkRenamed), `${body}\nexport const extra = 2;\n`);
  }, FIXTURE_HOOK_MS);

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
    expect(tracked.ok && tracked.value).toContain(cjkRenamed);
    expect(tracked.ok && tracked.value).toContain(spaced);
    const visible = await systemGit.listFiles(repo, { untracked: true });
    expect(visible.ok && visible.value).toContain(cjkRenamed);
  });

  it("changedFilesSince and dirtyFiles return the raw relative path", async () => {
    // `--no-renames` reports the rename as its old path deleted and its new
    // path added, both raw.
    const changed = await systemGit.changedFilesSince(repo, baseSha);
    expect(changed).toEqual({ ok: true, value: new Set([cjk, cjkRenamed, spaced]) });
    expect(await systemGit.dirtyFiles(repo)).toEqual({ ok: true, value: [cjkRenamed] });
  });

  it("renamedFilesSince maps raw old → new paths", async () => {
    const renames = await systemGit.renamedFilesSince(repo, baseSha);
    expect(renames.ok && renames.value.get(cjk)).toBe(cjkRenamed);
  });

  it("listFilesWithShas keys by the raw path and still sees divergence", async () => {
    const shas = await systemGit.listFilesWithShas(repo);
    expect(shas?.get(spaced)).toBe(await git(repo, `rev-parse ":${spaced}"`));
    expect(shas?.has(cjkRenamed)).toBe(true);
    expect(shas?.get(cjkRenamed)).toBeNull();
  });

  it("firstParentHistory reports raw touched paths", async () => {
    const history = valueOf(await systemGit.firstParentHistory(repo, { tip: tipFull }));
    expect(history).toHaveLength(2);
    expect(history[0].files).toEqual(
      expect.arrayContaining([cjk, cjkRenamed, spaced]),
    );
    expect(history[1].files).toEqual(expect.arrayContaining([cjk, spaced]));
    for (const commit of history) {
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

describe("historyTimeoutMs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives history reads two minutes by default", () => {
    vi.stubEnv(GIT_HISTORY_TIMEOUT_ENV, undefined);
    expect(historyTimeoutMs()).toBe(120_000);
  });

  it("takes a whole number of milliseconds from the env, read per call", () => {
    vi.stubEnv(GIT_HISTORY_TIMEOUT_ENV, "600000");
    expect(historyTimeoutMs()).toBe(600_000);
    vi.stubEnv(GIT_HISTORY_TIMEOUT_ENV, " 5000 ");
    expect(historyTimeoutMs()).toBe(5_000);
  });

  it.each(["", "fast", "-1", "1.5", "999", "1e9"])("falls back to the default for %j", (raw) => {
    vi.stubEnv(GIT_HISTORY_TIMEOUT_ENV, raw);
    expect(historyTimeoutMs()).toBe(120_000);
  });
});
