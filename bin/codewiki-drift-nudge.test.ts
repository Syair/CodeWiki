import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHermeticGit, hermeticEnv, type HermeticGit } from "@/test/hermetic-git";
import { scratchDir } from "@/test/scratch-dir";

const run = promisify(execFile);
const NUDGE = join(import.meta.dirname, "codewiki-drift-nudge.mjs");

describe("codewiki-drift-nudge", () => {
  let repo: string;
  let hermetic: HermeticGit;

  beforeEach(async () => {
    repo = await scratchDir("codewiki-nudge-");
    hermetic = await createHermeticGit();
  });

  afterEach(async () => {
    await hermetic.dispose();
    await rm(repo, { recursive: true, force: true });
  });

  /** A source root at `sub` ("" = the repository top level) whose Page cites src/a.ts. */
  async function stage(sub: string): Promise<string> {
    const root = sub ? join(repo, sub) : repo;
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, ".codewiki"), { recursive: true });
    await writeFile(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(
      join(root, ".codewiki", "index.json"),
      JSON.stringify({ pages: [{ title: "Alpha", path: "alpha.mdx", references: ["src/a.ts"] }] }),
      "utf8",
    );
    await hermetic.gitOk(repo, "init", "-q");
    await hermetic.gitOk(repo, "add", "-A");
    await hermetic.gitOk(repo, "commit", "-q", "-m", "init");
    await writeFile(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
    return root;
  }

  async function nudge(root: string): Promise<string> {
    const env = hermeticEnv(join(repo, "absent.gitconfig"));
    for (const name of Object.keys(env)) if (name.startsWith("CODEWIKI_")) delete env[name];
    const { stdout } = await run(process.execPath, [NUDGE, root], { cwd: root, env });
    return stdout;
  }

  it("names the Page citing a changed file at the repository top level", async () => {
    expect(await nudge(await stage(""))).toContain("1 wiki page(s) cite files you changed");
  });

  it("names it when the source root is a package below the top level", async () => {
    // References are relative to the source root; git's diff paths must be too.
    expect(await nudge(await stage(join("packages", "app")))).toContain("1 wiki page(s) cite files you changed");
  });

  /** A top-level source root whose only Page cites `cited`, committed clean. */
  async function stageCiting(cited: string): Promise<string> {
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, ".codewiki"), { recursive: true });
    await writeFile(join(repo, cited), "export const a = 1;\n", "utf8");
    await writeFile(
      join(repo, ".codewiki", "index.json"),
      JSON.stringify({ pages: [{ title: "Alpha", path: "alpha.mdx", references: [cited] }] }),
      "utf8",
    );
    await hermetic.gitOk(repo, "init", "-q");
    await hermetic.gitOk(repo, "add", "-A");
    await hermetic.gitOk(repo, "commit", "-q", "-m", "init");
    return repo;
  }

  it("names a Page citing a changed file whose path is not ASCII", async () => {
    // git C-quotes such a path in plain output ("\344\270\255…"), which never
    // matches the Routing map's reference; the NUL-separated form is raw.
    const root = await stageCiting("src/中文.ts");
    await writeFile(join(root, "src", "中文.ts"), "export const a = 2;\n", "utf8");
    expect(await nudge(root)).toContain("1 wiki page(s) cite files you changed");
  });

  it("names a Page citing a file a staged rename moved away", async () => {
    // With rename detection git lists only the new path, so the Page citing
    // the old one — the one now pointing at nothing — would go un-nudged.
    const root = await stageCiting("src/a.ts");
    await hermetic.gitOk(root, "mv", "src/a.ts", "src/b.ts");
    expect(await nudge(root)).toContain("1 wiki page(s) cite files you changed");
  });
});
