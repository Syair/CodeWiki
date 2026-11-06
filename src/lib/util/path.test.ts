import { join, parse, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  belowRoot,
  CASE_INSENSITIVE_FS,
  containsPath,
  normalizedRoots,
  pathIdentity,
  samePath,
  toPosixPath,
} from "./path";

describe("toPosixPath", () => {
  it("folds Windows separators without touching anything else", () => {
    expect(toPosixPath("src\\lib\\git.ts")).toBe("src/lib/git.ts");
    expect(toPosixPath("src/lib/git.ts")).toBe("src/lib/git.ts");
    expect(toPosixPath("src\\lib/git.ts")).toBe("src/lib/git.ts");
  });

  it("is lexical only — it neither normalizes nor rejects", () => {
    expect(toPosixPath("..\\..\\etc\\passwd")).toBe("../../etc/passwd");
    expect(toPosixPath("C:\\repo\\a.ts")).toBe("C:/repo/a.ts");
    expect(toPosixPath("./a/./b.ts")).toBe("./a/./b.ts");
    expect(toPosixPath("")).toBe("");
  });
});

describe("CASE_INSENSITIVE_FS", () => {
  it("is the host's case rule: Windows and macOS fold, everything else does not", () => {
    expect(CASE_INSENSITIVE_FS).toBe(process.platform === "win32" || process.platform === "darwin");
  });
});

describe("samePath (ADR-0023 wiki-dir comparison)", () => {
  const home = resolve("/home/u");

  it("treats an identical path as the same directory, distinct ones as different", () => {
    expect(samePath(join(home, "wiki"), join(home, "wiki"))).toBe(true);
    expect(samePath(join(home, "wiki"), join(home, "other"))).toBe(false);
  });

  it("normalizes `.`, `..`, separators and a trailing separator before comparing", () => {
    expect(samePath(join(home, "x", "..", "wiki"), join(home, "wiki"))).toBe(true);
    expect(samePath(`${home}/./wiki`, join(home, "wiki"))).toBe(true);
    expect(samePath(`${join(home, "wiki")}/`, join(home, "wiki"))).toBe(true);
  });

  it("folds case by the host's rule unless told otherwise", () => {
    // The WikiTarget env binding and the registry read this one rule, so a
    // macOS source root cannot be one project to the registry and a mismatch
    // to the binding.
    expect(samePath(join(home, "Wiki"), join(home, "wiki"))).toBe(CASE_INSENSITIVE_FS);
    expect(samePath(join(home, "Wiki"), join(home, "wiki"), { foldCase: true })).toBe(true);
    expect(samePath(join(home, "Wiki"), join(home, "wiki"), { foldCase: false })).toBe(false);
  });

  it("agrees with pathIdentity, the key a stored identity is compared through", () => {
    expect(pathIdentity(join(home, "Wiki")) === pathIdentity(join(home, "wiki"))).toBe(
      samePath(join(home, "Wiki"), join(home, "wiki")),
    );
  });
});

describe("containsPath", () => {
  const repo = resolve("/work/repo");

  it("contains itself and everything beneath it", () => {
    expect(containsPath(repo, repo)).toBe(true);
    expect(containsPath(repo, join(repo, "src", "a.ts"))).toBe(true);
    expect(containsPath(`${repo}/`, join(repo, "src"))).toBe(true);
  });

  it("never contains a sibling sharing the prefix, a parent, or anything else", () => {
    expect(containsPath(repo, `${repo}-old`)).toBe(false);
    expect(containsPath(repo, join(repo, ".."))).toBe(false);
    expect(containsPath(repo, resolve("/elsewhere"))).toBe(false);
  });

  it("lets a filesystem root contain every path on it", () => {
    const root = parse(repo).root;
    expect(containsPath(root, repo)).toBe(true);
    expect(containsPath(root, root)).toBe(true);
  });

  it("folds case by the host's rule, and exactly when a gate asks", () => {
    const upper = join(repo, "SRC");
    expect(containsPath(join(repo, "src"), upper)).toBe(CASE_INSENSITIVE_FS);
    expect(containsPath(join(repo, "src"), upper, { foldCase: false })).toBe(false);
    // Folding widens the spelling, never the boundary.
    expect(containsPath(repo, `${repo.toUpperCase()}-old`, { foldCase: true })).toBe(false);
  });
});

describe("normalizedRoots", () => {
  it("reads a posix and a backslash spelling as one root, without ./ or a trailing slash", () => {
    expect(normalizedRoots([".codewiki", ".codewiki/", "./.codewiki", ".codewiki\\"])).toEqual([
      ".codewiki",
      ".codewiki",
      ".codewiki",
      ".codewiki",
    ]);
    expect(normalizedRoots(["docs\\wiki", "docs/wiki"])).toEqual(["docs/wiki", "docs/wiki"]);
  });

  it("drops a root that names no directory beneath the top level", () => {
    expect(
      normalizedRoots([
        "",
        ".",
        "./",
        "..",
        "../wiki",
        "..\\wiki",
        "/abs/wiki",
        resolve("wiki"),
        "vendor/wiki",
      ]),
    ).toEqual(["vendor/wiki"]);
  });
});

describe("belowRoot", () => {
  const roots = normalizedRoots([".codewiki"]);

  it("matches the root itself and every path beneath it, in either spelling", () => {
    expect(belowRoot(".codewiki", roots)).toBe(true);
    expect(belowRoot(".codewiki/x.mdx", roots)).toBe(true);
    expect(belowRoot(".codewiki\\x.mdx", roots)).toBe(true);
    expect(belowRoot(".codewiki/.cache/deep/y.json", roots)).toBe(true);
  });

  it("never matches a sibling sharing the prefix, a nested namesake, or anything else", () => {
    expect(belowRoot(".codewiki-old/x.mdx", roots)).toBe(false);
    expect(belowRoot(".codewikix", roots)).toBe(false);
    expect(belowRoot("docs/.codewiki/x.mdx", roots)).toBe(false);
    expect(belowRoot("src/a.ts", roots)).toBe(false);
    expect(belowRoot(".codewiki/x.mdx", [])).toBe(false);
  });

  it("folds case only when asked", () => {
    // Git prints the index's spelling; the root is the filesystem's.
    expect(belowRoot(".CodeWiki/x.mdx", roots)).toBe(false);
    expect(belowRoot(".CodeWiki/x.mdx", roots, { foldCase: false })).toBe(false);
    expect(belowRoot(".CodeWiki/x.mdx", roots, { foldCase: true })).toBe(true);
    expect(belowRoot(".CodeWiki\\x.mdx", roots, { foldCase: true })).toBe(true);
    expect(belowRoot(".codewiki/x.mdx", normalizedRoots([".CodeWiki"]), { foldCase: true })).toBe(true);
    // Folding widens the spelling, never the boundary.
    expect(belowRoot(".CodeWiki-old/x.mdx", roots, { foldCase: true })).toBe(false);
  });
});
