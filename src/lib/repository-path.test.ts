import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { createFakeGit } from "@/test/fake-git";
import {
  canonicalizePageReferences,
  createRepositoryPathResolver,
  normalizeRepositoryPath,
  resolveContainedPath,
} from "./repository-path";

describe("repository path canonicalization", () => {
  let dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  it("normalizes separators and dot segments while rejecting unsafe paths", () => {
    expect(normalizeRepositoryPath(".\\src\\./auth//login.ts")).toBe("src/auth/login.ts");
    expect(normalizeRepositoryPath("src/../auth.ts")).toBeNull();
    expect(normalizeRepositoryPath("../auth.ts")).toBeNull();
    expect(normalizeRepositoryPath("/etc/passwd")).toBeNull();
    expect(normalizeRepositoryPath("C:\\auth.ts")).toBeNull();
  });

  it("rejects unsafe Citation paths at the authoring seam", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repository-path-"));
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/auth.ts"] }),
    );
    const result = await canonicalizePageReferences(
      [
        "---",
        "title: Auth",
        "type: flow",
        "generated_at_sha: fake123",
        "references: []",
        "---",
        "",
        'See <Citation path="../auth.ts" />.',
      ].join("\n"),
      resolvePath,
    );
    expect(result).toMatchObject({ ok: false });
  });

  it("resolves case variants to the unique tracked spelling", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repository-path-"));
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/Auth/Login.ts"] }),
    );
    await expect(resolvePath(".\\SRC\\auth\\login.ts")).resolves.toEqual({
      ok: true,
      path: "src/Auth/Login.ts",
    });
  });

  it("rejects ambiguous case collisions and keeps valid untracked paths", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repository-path-"));
    dirs.push(cwd);
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "new.ts"), "export const value = 1;\n", "utf8");
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({
        files: ["src/Auth.ts", "src/auth.ts"],
        untrackedFiles: ["src/new.ts"],
      }),
    );
    await expect(resolvePath("src/AUTH.ts")).resolves.toMatchObject({ ok: false });
    await expect(resolvePath(".\\src\\NEW.ts")).resolves.toEqual({
      ok: true,
      path: "src/new.ts",
    });
  });

  it("recovers canonical spelling for an existing ignored or Git-less file", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repository-path-"));
    dirs.push(cwd);
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "Ignored.ts"), "export const value = 1;\n", "utf8");
    const resolvePath = await createRepositoryPathResolver(cwd, createFakeGit());

    // The fake has no Git listing, so this exercises the working-tree seam.
    // Directory-entry matching keeps the expectation portable across
    // case-sensitive and case-insensitive hosts.
    await expect(resolvePath(".\\SRC\\ignored.ts")).resolves.toEqual({
      ok: true,
      path: "src/Ignored.ts",
    });
  });

  it("rewrites body Citation and frontmatter Reference spellings together", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repository-path-"));
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/Auth.ts"] }),
    );
    const source = [
      "---",
      "title: Auth",
      "type: flow",
      "generated_at_sha: fake123",
      "references:",
      "  - kind: file",
      "    path: SRC\\\\auth.ts",
      "---",
      "",
      'See <Citation path=".\\\\src\\\\auth.ts" />.',
      "",
    ].join("\n");
    const result = await canonicalizePageReferences(source, resolvePath);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toContain("path: src/Auth.ts");
    expect(result.source).toContain('<Citation path="src/Auth.ts" />');
  });

  it("masks a fence after a blank line without stalling the scan", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repository-path-"));
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/Auth.ts"] }),
    );
    // The blank line before the fence is the regression: the fence probe used
    // to match across it, mask nothing, and pin the scan on the blank line
    // forever (vitest's timeout is what fails here without the fix).
    const source = [
      "---",
      "title: Auth",
      "type: flow",
      "generated_at_sha: fake123",
      "references: []",
      "---",
      "",
      'See <Citation path=".\\\\src\\\\auth.ts" />.',
      "",
      "```md",
      '  <Citation path="SRC/auth.ts" />',
      "```",
      "",
      "  ```md",
      '<Citation path="src\\\\AUTH.ts" />',
      "  ```",
      "",
    ].join("\n");
    const result = await canonicalizePageReferences(source, resolvePath);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Only the prose Citation is rewritten; both fenced ones (flush and
    // indented fences) stay masked and untouched.
    expect(result.source).toContain('<Citation path="src/Auth.ts" />');
    expect(result.source).toContain('<Citation path="SRC/auth.ts" />');
    expect(result.source).toContain('<Citation path="src\\\\AUTH.ts" />');
  });
});

describe("resolveContainedPath", () => {
  let dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  async function fixture(): Promise<string> {
    const cwd = await mkdtemp(join(tmpdir(), "contained-path-"));
    dirs.push(cwd);
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), "export const value = 1;\n", "utf8");
    return cwd;
  }

  it("returns the canonical path for a contained file", async () => {
    const cwd = await fixture();
    const result = await resolveContainedPath(cwd, "src\\auth.ts", {
      lexical: "repository",
    });
    expect(result).toMatchObject({ ok: true, path: "src/auth.ts", ext: ".ts" });
  });

  it("applies the strict repository rule to every traversal segment", async () => {
    const cwd = await fixture();
    // The `repository` policy rejects an interior `..` outright...
    await expect(
      resolveContainedPath(cwd, "src/../src/auth.ts", { lexical: "repository" }),
    ).resolves.toMatchObject({ ok: false, reason: "not-relative" });
    // ...while the source seam's looser rule resolves it back inside the root.
    await expect(
      resolveContainedPath(cwd, "src/../src/auth.ts", { lexical: "relative" }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("separates a lexical refusal from an escape, under both policies", async () => {
    const cwd = await fixture();
    for (const lexical of ["repository", "relative"] as const) {
      await expect(
        resolveContainedPath(cwd, resolve(cwd, "src/auth.ts"), { lexical }),
      ).resolves.toMatchObject({ ok: false, reason: "not-relative" });
      await expect(
        resolveContainedPath(cwd, "a\0b.ts", { lexical }),
      ).resolves.toMatchObject({ ok: false, reason: "not-relative" });
    }
    await expect(
      resolveContainedPath(cwd, "../outside.ts", { lexical: "relative" }),
    ).resolves.toMatchObject({ ok: false, reason: "escapes-root" });
  });

  it("enforces an extension policy before touching the filesystem", async () => {
    const cwd = await fixture();
    await expect(
      resolveContainedPath(cwd, "src/secret.env", {
        lexical: "repository",
        allowedExtensions: new Set([".ts"]),
      }),
    ).resolves.toEqual({ ok: false, reason: "extension-not-allowed", ext: ".env" });
    // The file need not exist: the refusal precedes any I/O.
    await expect(
      resolveContainedPath(cwd, "src/auth.ts", {
        lexical: "repository",
        allowedExtensions: new Set([".ts"]),
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("hands the caller the errno instead of choosing a domain meaning", async () => {
    const cwd = await fixture();
    const result = await resolveContainedPath(cwd, "src/gone.ts", {
      lexical: "repository",
    });
    expect(result).toMatchObject({ ok: false, reason: "io-error" });
    if (result.ok || result.reason !== "io-error") return;
    expect(result.error.code).toBe("ENOENT");
  });
});
