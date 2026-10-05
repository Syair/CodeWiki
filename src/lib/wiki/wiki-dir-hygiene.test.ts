import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHermeticGit, type GitResult, type HermeticGit } from "@/test/hermetic-git";
import {
  CACHE_DIR_GITIGNORE,
  HYGIENE_BLOCK_BEGIN,
  HYGIENE_BLOCK_END,
  WIKI_GITATTRIBUTES_RULES,
  WIKI_GITIGNORE_RULES,
  checkWikiDirHygiene,
  ensureWikiCacheDir,
  ensureWikiDirHygiene,
  withHygieneBlock,
} from "./wiki-dir-hygiene";
import {
  cacheDir,
  cacheGitignorePath,
  routingMapKeyPath,
  wikiGitattributesPath,
  wikiGitignorePath,
} from "./layout";

let hermetic: HermeticGit;
beforeAll(async () => {
  hermetic = await createHermeticGit();
});
afterAll(async () => {
  await hermetic?.dispose();
});

/**
 * Git without a shell or the machine's git config (`hermetic-git.ts`), so a
 * contributor's personal ignore rules cannot decide what this test sees.
 * Resolves on any exit code so callers can read it.
 */
const git = (cwd: string, ...args: string[]): Promise<GitResult> => hermetic.git(cwd, ...args);

const RULES = ["/.cache/", "*.tmp"] as const;

describe("withHygieneBlock (pure)", () => {
  it("writes a marked block into an empty file", () => {
    const out = withHygieneBlock("", RULES);
    const lines = out.split("\n");
    expect(lines[0]!.startsWith(HYGIENE_BLOCK_BEGIN)).toBe(true);
    expect(lines.slice(1, 3)).toEqual([...RULES]);
    expect(lines[3]).toBe(HYGIENE_BLOCK_END);
    expect(out.endsWith("\n")).toBe(true);
  });

  it("is idempotent: a file that already has every rule comes back as the same string", () => {
    const once = withHygieneBlock("node_modules/\n", RULES);
    expect(withHygieneBlock(once, RULES)).toBe(once);
  });

  it("keeps every user line, before and after the block, byte for byte", () => {
    const user = "# mine\nnode_modules/\n!keep.tmp";
    const out = withHygieneBlock(user, RULES);
    expect(out.startsWith("# mine\nnode_modules/\n!keep.tmp\n\n")).toBe(true);

    const withTail = `${out}# added later by the user\n/scratch/\n`;
    expect(withHygieneBlock(withTail, RULES)).toBe(withTail);
  });

  it("inserts only the missing rules into an existing block and removes nothing", () => {
    // A user deleted one of our rules and added their own inside the block.
    const edited = [
      "top",
      `${HYGIENE_BLOCK_BEGIN}: older wording`,
      "/.cache/",
      "my-own-rule",
      HYGIENE_BLOCK_END,
      "bottom",
      "",
    ].join("\n");
    const out = withHygieneBlock(edited, RULES);
    expect(out).toBe(
      [
        "top",
        `${HYGIENE_BLOCK_BEGIN}: older wording`,
        "/.cache/",
        "my-own-rule",
        "*.tmp",
        HYGIENE_BLOCK_END,
        "bottom",
        "",
      ].join("\n"),
    );
    expect(withHygieneBlock(out, RULES)).toBe(out);
  });

  it("follows a CRLF file's line endings and terminates an unterminated last line", () => {
    const out = withHygieneBlock("a\r\nb", RULES);
    expect(out.startsWith("a\r\nb\r\n\r\n")).toBe(true);
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(withHygieneBlock(out, RULES)).toBe(out);
  });

  it("appends a whole block when only an orphaned opening marker is left", () => {
    const orphan = `${HYGIENE_BLOCK_BEGIN}\nuser-line\n`;
    const out = withHygieneBlock(orphan, RULES);
    expect(out.startsWith(orphan)).toBe(true);
    expect(out.split("\n").filter((line) => line === HYGIENE_BLOCK_END)).toHaveLength(1);
    expect(withHygieneBlock(out, RULES)).toBe(out);
  });
});

describe("ensureWikiDirHygiene (on disk)", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("creates both files once, then leaves them untouched", async () => {
    root = await mkdtemp(join(tmpdir(), "wiki-hygiene-"));
    const wikiDir = join(root, "wiki");

    expect(await ensureWikiDirHygiene(wikiDir)).toEqual({ gitignore: true, gitattributes: true });
    const ignore = await readFile(wikiGitignorePath(wikiDir), "utf8");
    const attributes = await readFile(wikiGitattributesPath(wikiDir), "utf8");
    for (const rule of WIKI_GITIGNORE_RULES) expect(ignore).toContain(`\n${rule}\n`);
    for (const rule of WIKI_GITATTRIBUTES_RULES) expect(attributes).toContain(`\n${rule}\n`);

    expect(await ensureWikiDirHygiene(wikiDir)).toEqual({ gitignore: false, gitattributes: false });
    expect(await readFile(wikiGitignorePath(wikiDir), "utf8")).toBe(ignore);
    expect(await readFile(wikiGitattributesPath(wikiDir), "utf8")).toBe(attributes);
  });

  it("checkWikiDirHygiene reports what ensure would write, and writes nothing", async () => {
    root = await mkdtemp(join(tmpdir(), "wiki-hygiene-check-"));
    await writeFile(join(root, ".gitignore"), "drafts/\n", "utf8");

    expect(await checkWikiDirHygiene(root)).toEqual({ gitignore: true, gitattributes: true });
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("drafts/\n");
    expect(await readdir(root)).toEqual([".gitignore"]);

    await ensureWikiDirHygiene(root);
    expect(await checkWikiDirHygiene(root)).toEqual({ gitignore: false, gitattributes: false });
  });

  it("extends a user's existing files without dropping their lines", async () => {
    root = await mkdtemp(join(tmpdir(), "wiki-hygiene-user-"));
    await writeFile(join(root, ".gitignore"), "drafts/\n", "utf8");
    await writeFile(join(root, ".gitattributes"), "*.png binary\n", "utf8");

    await ensureWikiDirHygiene(root);
    const ignore = await readFile(join(root, ".gitignore"), "utf8");
    const attributes = await readFile(join(root, ".gitattributes"), "utf8");
    expect(ignore.startsWith("drafts/\n")).toBe(true);
    expect(attributes.startsWith("*.png binary\n")).toBe(true);
    for (const text of [ignore, attributes]) {
      expect(text).not.toMatch(/survey|clusters/);
    }
  });
});

describe("ensureWikiCacheDir (on disk)", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("creates .cache/ ignoring itself, writes nothing beside it, and keeps a user's edit", async () => {
    root = await mkdtemp(join(tmpdir(), "wiki-cache-dir-"));
    const wikiDir = join(root, "wiki");

    expect(await ensureWikiCacheDir(wikiDir)).toBe(cacheDir(wikiDir));
    expect(await readFile(cacheGitignorePath(wikiDir), "utf8")).toBe(CACHE_DIR_GITIGNORE);
    // A read calls this, so it must not add a file git could see.
    expect(await readdir(wikiDir)).toEqual([".cache"]);

    // Create-only: an existing ignore file, even an edited one, is left alone.
    await writeFile(cacheGitignorePath(wikiDir), "*\n!keep.json\n", "utf8");
    await ensureWikiCacheDir(wikiDir);
    expect(await readFile(cacheGitignorePath(wikiDir), "utf8")).toBe("*\n!keep.json\n");
  });
});

/**
 * What git actually does with the rules, in both deployment shapes: the wiki
 * dir inside a code repository, and the wiki dir as a repository of its own.
 */
describe.each([
  { shape: "in-repo .codewiki", wikiSubdir: ".codewiki" },
  { shape: "its own wiki repository", wikiSubdir: "" },
])("wiki dir hygiene under real git ($shape)", ({ wikiSubdir }) => {
  let repo = "";
  afterEach(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
  });

  it("ignores machine-local state and never the committed audit trails", async () => {
    repo = await realpath(await mkdtemp(join(tmpdir(), "wiki-hygiene-git-")));
    expect((await git(repo, "init", "-q")).code).toBe(0);
    const wikiDir = wikiSubdir ? join(repo, wikiSubdir) : repo;
    await ensureWikiDirHygiene(wikiDir);

    const ignored = [
      ".cache/routing-map.key",
      ".cache/scouts/slice.json",
      ".locks/planning-backlog/owner",
      "auth.mdx.0f4c.tmp",
      "index.json.9a1b.tmp",
    ];
    const kept = [
      "auth.mdx",
      "index.json",
      "policy.json",
      ".survey.md",
      ".clusters.json",
      ".gitignore",
      ".gitattributes",
    ];
    for (const rel of [...ignored, ...kept]) {
      const path = join(wikiDir, rel);
      await mkdir(dirname(path), { recursive: true });
      if (rel !== ".gitignore" && rel !== ".gitattributes") await writeFile(path, "x\n", "utf8");
    }

    const prefix = wikiSubdir ? `${wikiSubdir}/` : "";
    const probe = [...ignored, ...kept].map((rel) => `${prefix}${rel}`);
    const result = await git(repo, "check-ignore", ...probe);
    const reported = result.stdout.split(/\r?\n/).filter(Boolean).sort();
    expect(reported).toEqual(ignored.map((rel) => `${prefix}${rel}`).sort());

    const attrs = await git(
      repo,
      "check-attr",
      "eol",
      "linguist-generated",
      "--",
      `${prefix}auth.mdx`,
      `${prefix}index.json`,
      `${prefix}policy.json`,
    );
    const lines = attrs.stdout.split(/\r?\n/).filter(Boolean);
    expect(lines).toEqual([
      `${prefix}auth.mdx: eol: lf`,
      `${prefix}auth.mdx: linguist-generated: unspecified`,
      `${prefix}index.json: eol: lf`,
      `${prefix}index.json: linguist-generated: set`,
      `${prefix}policy.json: eol: lf`,
      `${prefix}policy.json: linguist-generated: unspecified`,
    ]);
  }, 60_000);

  it("keeps a self-ignoring .cache/ out of git status when the wiki dir has no block", async () => {
    // A wiki committed before the hygiene block existed: a read still writes
    // under `.cache/` (the Routing map's trust key, the import-graph snapshot).
    repo = await realpath(await mkdtemp(join(tmpdir(), "wiki-cache-git-")));
    expect((await git(repo, "init", "-q")).code).toBe(0);
    const wikiDir = wikiSubdir ? join(repo, wikiSubdir) : repo;
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "auth.mdx"), "x\n", "utf8");
    expect((await git(repo, "add", "-A")).code).toBe(0);
    expect((await git(repo, "commit", "-q", "-m", "wiki")).code).toBe(0);

    await ensureWikiCacheDir(wikiDir);
    await writeFile(routingMapKeyPath(wikiDir), "{}\n", "utf8");
    await mkdir(join(cacheDir(wikiDir), "scouts"), { recursive: true });
    await writeFile(join(cacheDir(wikiDir), "scouts", "slice.json"), "{}\n", "utf8");

    // `--untracked-files=normal` so no config can make "clean" vacuous.
    const status = await git(repo, "status", "--porcelain", "--untracked-files=normal");
    expect(status).toMatchObject({ code: 0, stdout: "" });
    const ignored = await git(repo, "status", "--porcelain", "--untracked-files=normal", "--ignored");
    const prefix = wikiSubdir ? `${wikiSubdir}/` : "";
    expect(ignored.stdout.split(/\r?\n/).filter(Boolean)).toEqual([`!! ${prefix}.cache/`]);
  }, 60_000);
});

/**
 * This repository's own dogfood wiki (P4b). Its root `.gitignore` once hid
 * every dot-file under `.codewiki/`, which also hid the audit trails ADR-0011
 * and ADR-0022 commit and the hygiene files a Publication write adds. These pin
 * the narrower rule against the real repository, so a broad pattern creeping
 * back fails here rather than silently dropping those files from a commit.
 */
describe("this repository's dogfood wiki", () => {
  // Vitest runs from the repository root, whichever checkout that is.
  const repo = process.cwd();
  const ignored = async (path: string): Promise<boolean> =>
    (await git(repo, "check-ignore", "-q", "--no-index", path)).code === 0;

  it("keeps the wiki dir's committed dot-files trackable", async () => {
    for (const path of [
      ".codewiki/.gitignore",
      ".codewiki/.gitattributes",
      ".codewiki/.survey.md",
      ".codewiki/.clusters.json",
    ]) {
      expect(await ignored(path), path).toBe(false);
    }
  });

  it("still ignores the wiki dir's machine-local state", async () => {
    for (const path of [
      ".codewiki/.cache/routing-map.key",
      ".codewiki/.locks/refresh.lock",
      ".codewiki/auth.0a1b2c.tmp",
    ]) {
      expect(await ignored(path), path).toBe(true);
    }
  });

  it("commits hygiene files that already carry every rule", async () => {
    const wikiDir = join(repo, ".codewiki");
    for (const [path, rules] of [
      [wikiGitignorePath(wikiDir), WIKI_GITIGNORE_RULES],
      [wikiGitattributesPath(wikiDir), WIKI_GITATTRIBUTES_RULES],
    ] as const) {
      const text = await readFile(path, "utf8");
      // Unchanged means the next Publication write leaves them untouched.
      expect(withHygieneBlock(text, rules), path).toBe(text);
    }
  });
});
