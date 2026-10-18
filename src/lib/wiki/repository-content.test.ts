import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit, type FakeGitFixture } from "@/test/fake-git";
import {
  importGraphContentIdentity,
  repositoryContentKey,
} from "./repository-content";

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

  it("matches its exclude roots case-exactly on every platform", async () => {
    // Only a Revalidation's clean check folds case (publication.ts); this key
    // keeps the exact match it always had, so a differently cased spelling
    // still moves it.
    const clean = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [],
      files: ["src/tracked.ts", ".CodeWiki/.survey.md"],
    });
    const changedWiki = createFakeGit({
      headSha: "abc1234",
      dirtyFiles: [".CodeWiki/.survey.md"],
      files: ["src/tracked.ts", ".CodeWiki/.survey.md"],
    });
    const options = { excludeRoots: [".codewiki"] };

    expect(await repositoryContentKey(cwd, changedWiki, options)).not.toBe(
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

/**
 * The graph-scoped identity: keyed on the build's inputs (node file list +
 * node contents + policy version), never on HEAD — a wiki-only commit must
 * not re-parse the repo (ADR-0022; the exclude set defines nodes).
 */
describe("importGraphContentIdentity", () => {
  let cwd: string;

  const NODE_SHAS = { "src/a.ts": "blob-a1", "src/b.ts": "blob-b1" };

  const fake = (over: Partial<FakeGitFixture> = {}) => {
    const fileShas = over.fileShas ?? NODE_SHAS;
    return createFakeGit({
      headSha: "sha1",
      dirtyFiles: [],
      files: Object.keys(fileShas),
      fileShas,
      ...over,
    });
  };

  const keyOf = async (git = fake()) =>
    (await importGraphContentIdentity(cwd, git))?.key ?? null;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "import-graph-identity-"));
    await mkdir(join(cwd, "src"), { recursive: true });
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("ignores HEAD churn and non-node files — a wiki/docs-only commit keeps the key", async () => {
    const before = await keyOf(
      fake({
        fileShas: {
          ...NODE_SHAS,
          ".codewiki/page.mdx": "wiki-1",
          "docs/adr/0001.md": "adr-1",
        },
      }),
    );
    // The dogfooding commit: HEAD rotates, wiki/docs blobs move, docs go
    // dirty, notes appear untracked — no node input changed.
    const after = await keyOf(
      fake({
        headSha: "sha2",
        fileShas: {
          ...NODE_SHAS,
          ".codewiki/page.mdx": "wiki-2",
          "docs/adr/0001.md": null,
        },
        untrackedFiles: ["docs/notes.md"],
      }),
    );
    expect(before).not.toBeNull();
    expect(after).toBe(before);
  });

  it("ignores excluded language-bearing files (tests never key the graph)", async () => {
    const before = await keyOf(
      fake({ fileShas: { ...NODE_SHAS, "src/a.test.ts": "t1" } }),
    );
    const after = await keyOf(
      fake({ fileShas: { ...NODE_SHAS, "src/a.test.ts": "t2" } }),
    );
    expect(after).toBe(before);
  });

  it("moves when a node file's blob changes (a committed source edit)", async () => {
    const before = await keyOf();
    const after = await keyOf(
      fake({ fileShas: { ...NODE_SHAS, "src/a.ts": "blob-a2" } }),
    );
    expect(after).not.toBe(before);
  });

  it("moves when a node file is added or deleted", async () => {
    const base = await keyOf();
    const added = await keyOf(
      fake({ fileShas: { ...NODE_SHAS, "src/c.ts": "blob-c1" } }),
    );
    const removed = await keyOf(fake({ fileShas: { "src/a.ts": "blob-a1" } }));
    expect(added).not.toBe(base);
    expect(removed).not.toBe(base);
    expect(added).not.toBe(removed);
  });

  it("digests a divergent node file's working tree, so a same-sha edit moves the key", async () => {
    // Null sha: git won't vouch the index blob describes the working tree.
    const git = fake({ fileShas: { ...NODE_SHAS, "src/a.ts": null } });
    await writeFile(join(cwd, "src", "a.ts"), "export const a = 1;\n", "utf8");
    const before = await keyOf(git);
    await writeFile(join(cwd, "src", "a.ts"), "export const a = 2;\n", "utf8");
    expect(await keyOf(git)).not.toBe(before);
  });

  it("moves when an untracked node file appears", async () => {
    const before = await keyOf();
    await writeFile(join(cwd, "src", "new.ts"), "export const added = 1;\n", "utf8");
    const after = await keyOf(fake({ untrackedFiles: ["src/new.ts"] }));
    expect(after).not.toBe(before);
  });

  it("returns the full tracked walk alongside node-only identities", async () => {
    const identity = await importGraphContentIdentity(
      cwd,
      fake({ fileShas: { ...NODE_SHAS, "README.md": "readme-1" } }),
    );
    // The build walks every tracked file (its own filter picks nodes)...
    expect(identity?.tracked).toEqual(["src/a.ts", "src/b.ts", "README.md"]);
    // ...but only node files carry identities into the key and memo.
    expect([...identity!.identities.keys()].sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("returns null when git can't vouch for the file set", async () => {
    // No sha listing at all.
    expect(
      await importGraphContentIdentity(
        cwd,
        createFakeGit({ headSha: "sha1", files: ["src/a.ts"] }),
      ),
    ).toBeNull();
    // Shas but no visible-file listing (untracked set unknown).
    expect(
      await importGraphContentIdentity(
        cwd,
        createFakeGit({ headSha: "sha1", fileShas: NODE_SHAS }),
      ),
    ).toBeNull();
  });
});
