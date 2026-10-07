import { execFile as execFileCb } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import {
  AnchorError,
  acquireAnchor,
  acquireDiffAnchor,
  withAnchor,
  withDiffAnchor,
} from "./anchor";

const execFile = promisify(execFileCb);

/** A throwaway repo with two commits, so anchoring can be observed to differ. */
async function fixtureRepo(): Promise<{ root: string; first: string; second: string }> {
  const root = await mkdtemp(join(tmpdir(), "codewiki-anchor-fixture-"));
  const run = async (...args: string[]) => {
    const { stdout } = await execFile("git", args, { cwd: root, windowsHide: true });
    return stdout.trim();
  };

  await run("init", "--quiet", "--initial-branch=main");
  await run("config", "user.email", "bench@example.test");
  await run("config", "user.name", "Bench");

  await mkdir(join(root, ".codewiki"));
  await writeFile(join(root, ".codewiki", "alpha.mdx"), "first", "utf8");
  await writeFile(join(root, "src.ts"), "export const v = 1;", "utf8");
  await run("add", "-A");
  await run("commit", "--quiet", "-m", "first");
  const first = await run("rev-parse", "--short", "HEAD");

  await writeFile(join(root, ".codewiki", "alpha.mdx"), "second", "utf8");
  await run("add", "-A");
  await run("commit", "--quiet", "-m", "second");
  const second = await run("rev-parse", "--short", "HEAD");

  return { root, first, second };
}

/**
 * Each case builds its own fixture repo (nine git spawns) and adds and removes
 * linked worktrees, 1-4s here under a full suite, which a loaded Windows
 * runner can stretch past vitest's default 5s.
 */
const GIT_WORKTREES = { timeout: 30_000 };

describe("acquireAnchor", GIT_WORKTREES, () => {
  it("checks out the requested commit, source and wiki together", async () => {
    const { root, first } = await fixtureRepo();
    const anchor = await acquireAnchor(root, first);

    try {
      // The wiki dir points inside the anchored tree, at that commit's content.
      expect(await readFile(join(anchor.wikiDir, "alpha.mdx"), "utf8")).toBe("first");
      expect(await readFile(join(anchor.root, "src.ts"), "utf8")).toContain("v = 1");
    } finally {
      await anchor.release();
    }
  });

  it("anchors the wiki to the same commit as the source, never to HEAD", async () => {
    const { root, first, second } = await fixtureRepo();

    const a = await acquireAnchor(root, first);
    const b = await acquireAnchor(root, second);
    try {
      expect(await readFile(join(a.wikiDir, "alpha.mdx"), "utf8")).toBe("first");
      expect(await readFile(join(b.wikiDir, "alpha.mdx"), "utf8")).toBe("second");
    } finally {
      await a.release();
      await b.release();
    }
  });

  it("refuses a sha that is not a hex object name", async () => {
    const { root } = await fixtureRepo();

    await expect(acquireAnchor(root, "--output=/tmp/x")).rejects.toBeInstanceOf(
      AnchorError,
    );
  });

  it("reports an unknown commit as an anchor error, not a raw git crash", async () => {
    const { root } = await fixtureRepo();

    await expect(acquireAnchor(root, "deadbee")).rejects.toBeInstanceOf(AnchorError);
  });

  it("leaves no worktree registered after release", async () => {
    const { root, first } = await fixtureRepo();
    const anchor = await acquireAnchor(root, first);
    await anchor.release();

    const { stdout } = await execFile("git", ["worktree", "list"], {
      cwd: root,
      windowsHide: true,
    });
    expect(stdout).not.toContain(anchor.root);
  });

  it("releases a worktree the benchmark dirtied", async () => {
    const { root, first } = await fixtureRepo();
    const anchor = await acquireAnchor(root, first);
    await writeFile(join(anchor.root, "src.ts"), "export const v = 99;", "utf8");

    await expect(anchor.release()).resolves.toBeUndefined();
  });

  it("is idempotent on a second release", async () => {
    const { root, first } = await fixtureRepo();
    const anchor = await acquireAnchor(root, first);
    await anchor.release();

    await expect(anchor.release()).resolves.toBeUndefined();
  });
});

describe("withAnchor", GIT_WORKTREES, () => {
  it("releases the worktree when the body throws", async () => {
    const { root, first } = await fixtureRepo();
    let captured = "";

    await expect(
      withAnchor(root, first, async (a) => {
        captured = a.root;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const { stdout } = await execFile("git", ["worktree", "list"], {
      cwd: root,
      windowsHide: true,
    });
    expect(stdout).not.toContain(captured);
  });

  it("returns the body's value", async () => {
    const { root, first } = await fixtureRepo();

    await expect(withAnchor(root, first, async (a) => a.sha)).resolves.toBe(first);
  });
});

/** Commit 1 is the wiki's baseline; commit 2 changes code and the wiki; commit 3 changes code only. */
async function diffFixture(): Promise<{ root: string; first: string; second: string; third: string }> {
  const root = await mkdtemp(join(tmpdir(), "codewiki-diff-fixture-"));
  const run = async (...args: string[]) => {
    const { stdout } = await execFile("git", args, { cwd: root, windowsHide: true });
    return stdout.trim();
  };
  const commit = async (message: string) => {
    await run("add", "-A");
    await run("commit", "--quiet", "-m", message);
    return run("rev-parse", "--short", "HEAD");
  };

  await run("init", "--quiet", "--initial-branch=main");
  await run("config", "user.email", "bench@example.test");
  await run("config", "user.name", "Bench");

  await mkdir(join(root, ".codewiki"));
  await writeFile(join(root, ".codewiki", "alpha.mdx"), "old alpha", "utf8");
  await writeFile(join(root, "src.ts"), "export const v = 1;", "utf8");
  const first = await commit("first");

  await writeFile(join(root, ".codewiki", "alpha.mdx"), "new alpha", "utf8");
  await writeFile(join(root, ".codewiki", "beta.mdx"), "added later", "utf8");
  await writeFile(join(root, "src.ts"), "export const v = 2;", "utf8");
  const second = await commit("second");

  await writeFile(join(root, "src.ts"), "export const v = 3;", "utf8");
  const third = await commit("third");

  return { root, first, second, third };
}

describe("acquireDiffAnchor (COD-212)", GIT_WORKTREES, () => {
  it("puts the old wiki over the new sources, committed and clean", async () => {
    const { root, first, second } = await diffFixture();
    const anchor = await acquireDiffAnchor(root, first, second);

    try {
      expect(await readFile(join(anchor.root, "src.ts"), "utf8")).toContain("v = 2");
      expect(await readFile(join(anchor.wikiDir, "alpha.mdx"), "utf8")).toBe("old alpha");
      // A Page added between the two shas is gone, not left behind.
      await expect(readFile(join(anchor.wikiDir, "beta.mdx"), "utf8")).rejects.toThrow();
      expect(anchor.changedPaths).toEqual(["src.ts"]);
      expect(anchor.shaBefore).toBe(first);

      const { stdout } = await execFile("git", ["status", "--porcelain"], {
        cwd: anchor.root,
        windowsHide: true,
      });
      expect(stdout.trim()).toBe("");
    } finally {
      await anchor.release();
    }
  });

  it("commits nothing when the change never touched the wiki", async () => {
    const { root, second, third } = await diffFixture();
    const anchor = await acquireDiffAnchor(root, second, third);

    try {
      const { stdout } = await execFile("git", ["rev-parse", "--short", "HEAD"], {
        cwd: anchor.root,
        windowsHide: true,
      });
      expect(stdout.trim()).toBe(third);
      expect(await readFile(join(anchor.wikiDir, "beta.mdx"), "utf8")).toBe("added later");
    } finally {
      await anchor.release();
    }
  });

  it("releases the worktree, and refuses a non-hex base", async () => {
    const { root, first, second } = await diffFixture();
    let captured = "";
    await withDiffAnchor(root, first, second, async (a) => {
      captured = a.root;
    });
    const { stdout } = await execFile("git", ["worktree", "list"], { cwd: root, windowsHide: true });
    expect(stdout).not.toContain(captured);

    await expect(acquireDiffAnchor(root, "--upload-pack=x", second)).rejects.toThrow(AnchorError);
  });
});

describe("acquireDiffAnchor trunk ref (COD-212)", GIT_WORKTREES, () => {
  it("points a private tracking ref at HEAD while held, and deletes it on release", async () => {
    const { root, first, second } = await diffFixture();
    const anchor = await acquireDiffAnchor(root, first, second);
    const ref = `refs/remotes/${anchor.trunkRemote}/main`;
    const show = async () =>
      (await execFile("git", ["for-each-ref", "--format=%(objectname)", ref], { cwd: root, windowsHide: true })).stdout.trim();

    try {
      expect(anchor.trunkRemote).toMatch(/^codewiki-bench-[0-9a-f]{8}$/);
      const { stdout: head } = await execFile("git", ["rev-parse", "HEAD"], {
        cwd: anchor.root,
        windowsHide: true,
      });
      expect(await show()).toBe(head.trim());
    } finally {
      await anchor.release();
    }
    expect(await show()).toBe("");
  });
});
