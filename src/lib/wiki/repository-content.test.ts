import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit } from "@/lib/git";
import { repositoryContentKey } from "./repository-content";

describe("repositoryContentKey", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "repository-content-"));
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "tracked.ts"), "export const tracked = true;\n", "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("is stable for the same clean HEAD", async () => {
    const git = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: ["src/tracked.ts"],
    });

    expect(await repositoryContentKey(cwd, git)).toBe(await repositoryContentKey(cwd, git));
  });

  it("changes when an untracked source appears beneath the same HEAD", async () => {
    const clean = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: ["src/tracked.ts"],
    });
    const before = await repositoryContentKey(cwd, clean);
    await writeFile(join(cwd, "src", "new.ts"), "export const added = true;\n", "utf8");
    const withUntracked = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: ["src/tracked.ts"],
      untrackedFiles: ["src/new.ts"],
    });

    expect(await repositoryContentKey(cwd, withUntracked)).not.toBe(before);
  });

  it("changes for same-size dirty edits beneath the same HEAD", async () => {
    const git = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: ["src/tracked.ts"],
      files: ["src/tracked.ts"],
    });
    const before = await repositoryContentKey(cwd, git);
    await writeFile(join(cwd, "src", "tracked.ts"), "export const tracked = fail;\n", "utf8");

    expect(await repositoryContentKey(cwd, git)).not.toBe(before);
  });

  it("ignores derived wiki output beneath the repository", async () => {
    const clean = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: ["src/tracked.ts", ".codewiki/.survey.md"],
    });
    const changedWiki = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [".codewiki/.survey.md"],
      files: ["src/tracked.ts", ".codewiki/.survey.md"],
    });
    const options = { excludeRoots: [".codewiki"] };

    expect(await repositoryContentKey(cwd, changedWiki, options)).toBe(
      await repositoryContentKey(cwd, clean, options),
    );
  });

  it("refuses caching when Git cannot supply the complete visible file set", async () => {
    const incomplete = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
    });

    expect(await repositoryContentKey(cwd, incomplete)).toBeNull();
  });
});
