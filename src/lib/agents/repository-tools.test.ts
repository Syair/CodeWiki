import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit } from "@/lib/git";
import { createRepositoryToolExecutor } from "./repository-tools";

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
