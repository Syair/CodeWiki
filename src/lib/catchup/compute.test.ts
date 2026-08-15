import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeCatchup, modalGeneratedSha } from "./compute";
import { WIKI_DIR } from "@/lib/wiki/read";
import { createFakeGit, type GitPort } from "@/lib/git";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";
import type { FileCache } from "@/lib/drift/check";

const exec = promisify(execCb);

async function git(cwd: string, args: string): Promise<string> {
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd },
  );
  return stdout.trim();
}

/** Write a `.codewiki/<slug>.mdx` page citing the given file paths. */
async function writePage(
  dir: string,
  slug: string,
  opts: { title: string; type: string; sha: string; refs: string[] },
): Promise<void> {
  const refs = opts.refs
    .map((p) => `  - kind: file\n    path: ${p}`)
    .join("\n");
  const mdx = `---
title: ${opts.title}
type: ${opts.type}
generated_at_sha: ${opts.sha}
references:
${refs}
---

Body for ${opts.title}.
`;
  await writeFile(join(dir, ".codewiki", `${slug}.mdx`), mdx, "utf8");
}

/**
 * Fixture repo:
 *   src/auth/login.ts, src/auth/session.ts, src/api/handler.ts, README.md
 * One committed baseline. A "Login flow" page cites the two auth files.
 */
async function makeRepo(): Promise<{ dir: string; baseSha: string }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-catchup-")));
  await git(dir, "init -q");
  await mkdir(join(dir, "src", "auth"), { recursive: true });
  await mkdir(join(dir, "src", "api"), { recursive: true });
  await mkdir(join(dir, ".codewiki"), { recursive: true });
  await writeFile(join(dir, "src/auth/login.ts"), "export const login = 1;\n");
  await writeFile(join(dir, "src/auth/session.ts"), "export const session = 1;\n");
  await writeFile(join(dir, "src/api/handler.ts"), "export const handler = 1;\n");
  await writeFile(join(dir, "README.md"), "# Repo\n");
  await git(dir, "add -A");
  await git(dir, 'commit -q -m "init"');
  const baseSha = await git(dir, "rev-parse --short HEAD");
  await writePage(dir, "login-flow", {
    title: "Login flow",
    type: "flow",
    sha: baseSha,
    refs: ["src/auth/login.ts", "src/auth/session.ts"],
  });
  return { dir, baseSha };
}

describe("computeCatchup", () => {
  let dir: string;
  let baseSha: string;

  beforeEach(async () => {
    ({ dir, baseSha } = await makeRepo());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports an empty delta when nothing changed since the baseline", async () => {
    const report = await computeCatchup(dir, join(dir, WIKI_DIR), baseSha);
    expect(report.noBaseline).toBe(false);
    expect(report.changedFileCount).toBe(0);
    expect(report.affectedPages).toEqual([]);
    expect(report.blindSpots).toEqual([]);
  });

  it("flags a page whose cited file changed as affected", async () => {
    await writeFile(join(dir, "src/auth/login.ts"), "export const login = 2;\n");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "change login"');

    const report = await computeCatchup(dir, join(dir, WIKI_DIR), baseSha);
    expect(report.commitCount).toBe(1);
    expect(report.changedFileCount).toBe(1);
    expect(report.affectedPages).toHaveLength(1);
    expect(report.affectedPages[0]).toMatchObject({
      slug: "login-flow",
      type: "flow",
      changedRefs: ["src/auth/login.ts"],
    });
    // The cited file changed but still resolves at file granularity → stale.
    expect(report.affectedPages[0].driftState).toBe("stale");
    expect(report.blindSpots).toEqual([]);
  });

  it("surfaces changed files no page cites as blind spots", async () => {
    await writeFile(join(dir, "src/api/handler.ts"), "export const handler = 2;\n");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "change handler"');

    const report = await computeCatchup(dir, join(dir, WIKI_DIR), baseSha);
    expect(report.affectedPages).toEqual([]);
    expect(report.blindSpots).toEqual([
      { dir: "src", files: ["src/api/handler.ts"] },
    ]);
    expect(report.blindSpotsTruncated).toBe(0);
  });

  it("separates affected pages from blind spots in a mixed change set", async () => {
    await writeFile(join(dir, "src/auth/session.ts"), "export const session = 9;\n");
    await writeFile(join(dir, "src/api/handler.ts"), "export const handler = 9;\n");
    await writeFile(join(dir, "README.md"), "# Repo edited\n");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "mixed"');

    const report = await computeCatchup(dir, join(dir, WIKI_DIR), baseSha);
    expect(report.changedFileCount).toBe(3);
    expect(report.affectedPages.map((p) => p.slug)).toEqual(["login-flow"]);
    expect(report.affectedPages[0].changedRefs).toEqual(["src/auth/session.ts"]);

    // Blind spots: handler (under src/) and README (repo root, dir ".").
    const dirs = report.blindSpots.map((b) => b.dir).sort();
    expect(dirs).toEqual([".", "src"]);
    const root = report.blindSpots.find((b) => b.dir === ".");
    expect(root?.files).toEqual(["README.md"]);
  });

  it("returns the no-baseline state when sinceSha is null", async () => {
    const report = await computeCatchup(dir, join(dir, WIKI_DIR), null);
    expect(report.noBaseline).toBe(true);
    expect(report.affectedPages).toEqual([]);
    expect(report.headSha).not.toBeNull();
  });

  it("treats a baseline sha absent from history as no-baseline", async () => {
    const report = await computeCatchup(dir, join(dir, WIKI_DIR), "deadbeef");
    expect(report.noBaseline).toBe(true);
  });

  it("does not throw outside a git repository", async () => {
    const plain = await realpath(await mkdtemp(join(tmpdir(), "codewiki-nogit-")));
    try {
      const report = await computeCatchup(plain, join(plain, WIKI_DIR), "somesha");
      expect(report.noBaseline).toBe(true);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("uses preloaded pages instead of reading the wiki directory again", async () => {
    const pages = await loadWikiPages(join(dir, WIKI_DIR));
    const report = await computeCatchup(
      dir,
      join(dir, "missing-wiki"),
      baseSha,
      {
        git: createFakeGit({
          headSha: baseSha,
          changedFiles: ["src/auth/login.ts"],
          commitCount: 1,
          files: ["src/auth/login.ts", "src/auth/session.ts"],
        }),
        pages,
      },
    );

    expect(report.affectedPages.map((page) => page.slug)).toEqual(["login-flow"]);
    expect(report.affectedPages[0].changedRefs).toEqual(["src/auth/login.ts"]);
  });

  it("shares drift caches across affected pages with repeated references", async () => {
    await writePage(dir, "second-flow", {
      title: "Second flow",
      type: "flow",
      sha: baseSha,
      refs: ["src/auth/login.ts", "src/auth/session.ts"],
    });
    const pages = await loadWikiPages(join(dir, WIKI_DIR));
    const baseGit = createFakeGit({
      headSha: baseSha,
      changedFiles: ["src/auth/login.ts"],
      commitCount: 1,
      files: ["src/auth/login.ts", "src/auth/session.ts"],
    });
    const calls = { changed: 0, listed: 0 };
    const git: GitPort = {
      ...baseGit,
      async changedFilesSince(cwd, sha) {
        calls.changed++;
        return baseGit.changedFilesSince(cwd, sha);
      },
      async listFiles(cwd, opts) {
        calls.listed++;
        return baseGit.listFiles(cwd, opts);
      },
    };
    const files: FileCache = new Map();
    const report = await computeCatchup(dir, join(dir, WIKI_DIR), baseSha, {
      git,
      pages,
      files,
    });

    expect(report.affectedPages.map((page) => page.slug)).toEqual([
      "login-flow",
      "second-flow",
    ]);
    expect(calls.changed).toBe(1); // catch-up prewarms the raw baseline set.
    expect(calls.listed).toBe(2); // one tracked + visible-untracked listing pair.
    expect([...files.keys()]).toEqual([
      "src/auth/login.ts",
      "src/auth/session.ts",
    ]);
  });

  it("drops a custom in-repo output path with normalized Windows separators", async () => {
    const customWiki = join(dir, "docs", "wiki");
    await mkdir(customWiki, { recursive: true });
    await writeFile(
      join(customWiki, "custom-page.mdx"),
      ["---", "id: CUSTOM", "title: Custom", "type: flow", `generated_at_sha: ${baseSha}`, "references: []", "---", "", "Body", ""].join("\n"),
      "utf8",
    );
    const pages = await loadWikiPages(customWiki);
    const report = await computeCatchup(dir, customWiki, baseSha, {
      pages,
      git: createFakeGit({
        headSha: baseSha,
        changedFiles: ["docs\\wiki\\custom-page.mdx"],
        commitCount: 1,
      }),
    });
    expect(report.changedFileCount).toBe(0);
    expect(report.blindSpots).toEqual([]);
  });

  it("does not filter source-relative paths when output is outside the repo", async () => {
    const externalWiki = await mkdtemp(join(tmpdir(), "codewiki-catchup-external-"));
    try {
      const report = await computeCatchup(dir, externalWiki, baseSha, {
        pages: [],
        git: createFakeGit({
          headSha: baseSha,
          changedFiles: ["docs/wiki/custom-page.mdx"],
          commitCount: 1,
        }),
      });
      expect(report.changedFileCount).toBe(1);
      expect(report.blindSpots).toEqual([
        { dir: "docs", files: ["docs/wiki/custom-page.mdx"] },
      ]);
    } finally {
      await rm(externalWiki, { recursive: true, force: true });
    }
  });
});

describe("modalGeneratedSha", () => {
  it("returns the most frequent sha", () => {
    expect(modalGeneratedSha(["a", "b", "a", "a", "b"])).toBe("a");
  });

  it("ignores null, undefined, and 'unknown'", () => {
    expect(modalGeneratedSha([null, undefined, "unknown", "x"])).toBe("x");
  });

  it("returns null when there is no usable sha", () => {
    expect(modalGeneratedSha([null, "unknown", undefined])).toBeNull();
  });
});
