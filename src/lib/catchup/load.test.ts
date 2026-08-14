import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import * as wikiPages from "@/lib/wiki/wiki-pages";
import { loadCatchup } from "./load";

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", [
    "-c",
    "user.email=test@codewiki",
    "-c",
    "user.name=codewiki-test",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ], { cwd });
  return stdout.trim();
}

describe("loadCatchup corpus reuse", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("loads the corpus once and passes it through report computation", async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-load-catchup-"));
    const wikiDir = join(dir, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(dir, "README.md"), "# test\n", "utf8");
    await git(dir, ["init", "-q"]);
    await git(dir, ["add", "README.md"]);
    await git(dir, ["commit", "-q", "-m", "init"]);
    const baseSha = await git(dir, ["rev-parse", "--short", "HEAD"]);
    await writeFile(
      join(wikiDir, "alpha.mdx"),
      `---\nid: A\ntitle: Alpha\ntype: flow\ngenerated_at_sha: ${baseSha}\n---\n\nBody.\n`,
      "utf8",
    );

    const pages = await wikiPages.loadWikiPages(wikiDir);
    const load = vi.spyOn(wikiPages, "loadWikiPages").mockResolvedValue(pages);
    try {
      await loadCatchup(dir, wikiDir, {
        path: dir,
        name: "test",
        addedAt: new Date(0).toISOString(),
        lastReviewedSha: baseSha,
      } satisfies Project);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });
});
