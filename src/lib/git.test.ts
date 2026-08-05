import { exec as execCb } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemGit } from "./git";

const exec = promisify(execCb);

async function git(cwd: string, args: string): Promise<string> {
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd },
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

  it("commitCountSince counts commits, null on failure", async () => {
    expect(await systemGit.commitCountSince(dir, baseSha)).toBe(1);
    expect(await systemGit.commitCountSince(plainDir, baseSha)).toBeNull();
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
    expect(await systemGit.commitCountSince(dir, baseFullSha)).toBe(1);
  });

  it("rejects a sha that is not a sha before it becomes argv", async () => {
    // `--output=<path>` is a real `git diff` option: reaching argv, it exits 0
    // having truncated <path>. Frontmatter shas come from the scanned repo, so
    // the shape check is the boundary — every call degrades to the usual null.
    const victim = join(dir, "INJECTED.txt");
    const payload = `--output=${victim}`;

    expect(await systemGit.changedFilesSince(dir, payload)).toBeNull();
    expect(await systemGit.renamedFilesSince(dir, payload)).toBeNull();
    expect(await systemGit.commitCountSince(dir, payload)).toBeNull();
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
