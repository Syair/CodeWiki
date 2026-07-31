import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit } from "@/lib/git";
import {
  createRepositoryToolExecutor,
  normalizeRepositoryPath,
} from "./repository-tools";

describe("DeepSeek repository tools", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-deepseek-tools-"));
    await writeFile(join(cwd, "a.ts"), "export const alpha = 1;\n", "utf8");
    await writeFile(
      join(cwd, "late.ts"),
      Array.from({ length: 700 }, (_, index) =>
        index === 649 ? "const uniqueNeedle = true;" : `// line ${index + 1}`,
      ).join("\n"),
      "utf8",
    );
    await writeFile(join(cwd, "secret.pem"), "PRIVATE", "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("lists only tracked files with allowed text/source extensions", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts", "secret.pem"] }),
    );
    const output = JSON.parse(await tools.execute("list_files", "{}"));
    expect(output.files).toEqual(["a.ts", "late.ts"]);
  });

  it("reads bounded tracked files and rejects anything outside the universe", async () => {
    const tools = createRepositoryToolExecutor(cwd, createFakeGit({ files: ["a.ts"] }));
    const opened = JSON.parse(
      await tools.execute("read_file", '{"path":"a.ts"}'),
    );
    expect(opened.window.body).toContain("alpha");

    const rejected = JSON.parse(
      await tools.execute("read_file", '{"path":"../secret.pem"}'),
    );
    expect(rejected).toMatchObject({ ok: false });
    expect(JSON.stringify(rejected)).not.toContain("PRIVATE");
  });

  it("normalizes path aliases and rejects anything that cannot name a tracked file", () => {
    expect(normalizeRepositoryPath("src\\auth\\login.ts")).toBe("src/auth/login.ts");
    expect(normalizeRepositoryPath("./a.ts")).toBe("a.ts");
    expect(normalizeRepositoryPath("src//./auth/login.ts")).toBe("src/auth/login.ts");
    expect(normalizeRepositoryPath("../secret.pem")).toBeNull();
    expect(normalizeRepositoryPath("src/../secret.pem")).toBeNull();
    expect(normalizeRepositoryPath("/etc/passwd")).toBeNull();
    expect(normalizeRepositoryPath("C:/secrets.json")).toBeNull();
    expect(normalizeRepositoryPath("a.ts\0")).toBeNull();
    expect(normalizeRepositoryPath("")).toBeNull();
  });

  it("restricts a scoped executor to its allowlist, including alias attempts", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
      ["a.ts"],
    );

    const listed = JSON.parse(await tools.execute("list_files", "{}"));
    expect(listed.files).toEqual(["a.ts"]);

    // A tracked file outside the scope is rejected like an untracked one.
    const outOfScope = JSON.parse(await tools.execute("read_file", '{"path":"late.ts"}'));
    expect(outOfScope).toMatchObject({ ok: false });

    // Aliases of the scoped file normalize and pass; traversal aliases do not.
    const aliased = JSON.parse(await tools.execute("read_file", '{"path":".\\\\a.ts"}'));
    expect(aliased.window.body).toContain("alpha");
    const traversal = JSON.parse(
      await tools.execute("read_file", '{"path":"sub/../a.ts"}'),
    );
    expect(traversal).toMatchObject({ ok: false });

    const scopedSearch = JSON.parse(
      await tools.execute("search_text", '{"query":"line","paths":["late.ts"]}'),
    );
    expect(scopedSearch).toMatchObject({ ok: false });
  });

  it("treats a scope entry as a directory prefix over the tracked universe", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({
        files: ["src/auth/login.ts", "src/auth/token.ts", "src/other.ts", "a.ts"],
      }),
      ["src/auth", "missing/dir"],
    );
    const listed = JSON.parse(await tools.execute("list_files", "{}"));
    expect(listed.files).toEqual(["src/auth/login.ts", "src/auth/token.ts"]);
  });

  it("fails closed when every scope entry is malformed", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
      ["../outside", "/absolute"],
    );
    const listed = JSON.parse(await tools.execute("list_files", "{}"));
    expect(listed.files).toEqual([]);
    const read = JSON.parse(await tools.execute("read_file", '{"path":"a.ts"}'));
    expect(read).toMatchObject({ ok: false });
  });

  it("searches beyond the first source window without exposing untracked files", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
    );
    const output = JSON.parse(
      await tools.execute("search_text", '{"query":"uniqueNeedle"}'),
    );
    expect(output.matches).toEqual([
      expect.objectContaining({ path: "late.ts", line: 650 }),
    ]);
  });
});
