import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoFileReader } from "./repo-file";

describe("repoFileReader", () => {
  let dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  it("reads repository-relative paths as UTF-8 text", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repo-file-"));
    dirs.push(cwd);
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "a.ts"), "export const café = 1;\n", "utf8");

    const read = repoFileReader(cwd);
    await expect(read("src/a.ts")).resolves.toBe("export const café = 1;\n");
    // Posix input on a Windows host is `join`'s problem, not the caller's.
    await expect(read(join("src", "a.ts"))).resolves.toBe("export const café = 1;\n");
  });

  it("rejects for a missing file, so callers can classify the errno", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "repo-file-"));
    dirs.push(cwd);
    await expect(repoFileReader(cwd)("gone.ts")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
