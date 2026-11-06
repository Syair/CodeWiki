import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { createFakeGit } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";
import {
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

  it("resolves case variants to the unique tracked spelling", async () => {
    const cwd = await scratchDir("repository-path-");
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
    const cwd = await scratchDir("repository-path-");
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
    const cwd = await scratchDir("repository-path-");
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
});

describe("resolveContainedPath", () => {
  let dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  async function fixture(): Promise<string> {
    const cwd = await scratchDir("contained-path-");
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
    // The extension table's own rule: a dotfile has no extension, and a dot
    // in a directory name is not the file's.
    for (const path of ["src/.ts", "src.ts/Makefile"]) {
      await expect(
        resolveContainedPath(cwd, path, {
          lexical: "repository",
          allowedExtensions: new Set([".ts"]),
        }),
      ).resolves.toEqual({ ok: false, reason: "extension-not-allowed", ext: "" });
    }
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
