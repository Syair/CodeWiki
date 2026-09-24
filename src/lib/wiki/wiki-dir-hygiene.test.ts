import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  HYGIENE_BLOCK_BEGIN,
  HYGIENE_BLOCK_END,
  WIKI_GITATTRIBUTES_RULES,
  WIKI_GITIGNORE_RULES,
  ensureWikiDirHygiene,
  withHygieneBlock,
} from "./wiki-dir-hygiene";
import { wikiGitattributesPath, wikiGitignorePath } from "./layout";

const run = promisify(execFile);

/**
 * Run git without a shell; resolve on any exit code so callers can read it.
 * The machine's global excludes file is swapped for the repository's own
 * (comment-only) one, so a contributor's personal ignore rules cannot decide
 * what this test sees.
 */
async function git(cwd: string, ...args: string[]): Promise<{ code: number; stdout: string }> {
  const excludes = join(cwd, ".git", "info", "exclude");
  try {
    const { stdout } = await run("git", ["-c", `core.excludesFile=${excludes}`, ...args], { cwd });
    return { code: 0, stdout };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string };
    return { code: typeof failed.code === "number" ? failed.code : 1, stdout: failed.stdout ?? "" };
  }
}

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
});
