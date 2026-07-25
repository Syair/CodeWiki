import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { samePath } from "./registry";

/**
 * `samePath` backs the ADR-0023 collision guard and migrate no-op check. These
 * exercise only the pure comparison helper — they never load or write the
 * registry, so the real `~/.codewiki/config.json` is untouched.
 */
describe("samePath (ADR-0023 wiki-dir comparison)", () => {
  it("treats an identical path as the same directory", () => {
    expect(samePath("/home/u/wiki", "/home/u/wiki")).toBe(true);
  });

  it("treats distinct directories as different", () => {
    expect(samePath("/home/u/wiki", "/home/u/other")).toBe(false);
  });

  it("normalizes `.` and `..` before comparing", () => {
    expect(samePath("/home/u/x/../wiki", "/home/u/wiki")).toBe(true);
    expect(samePath("/home/u/./wiki", join("/home/u", "wiki"))).toBe(true);
  });

  it("folds case to match the host filesystem's case sensitivity", () => {
    // Case-insensitive on Windows + default macOS, case-sensitive on Linux.
    // Asserting the platform contract catches a regression to a raw
    // case-sensitive `===` (which would miss a real collision on Win/macOS).
    const caseInsensitive =
      process.platform === "win32" || process.platform === "darwin";
    expect(samePath("/Home/U/Wiki", "/home/u/wiki")).toBe(caseInsensitive);
  });
});

/**
 * The stateful half. `CONFIG_DIR` is derived from `homedir()` at module load,
 * so each case points `HOME`/`USERPROFILE` at a throwaway directory and
 * re-imports the module — the user's real `~/.codewiki/config.json` is never
 * read or written. `home` and `workspace` are deliberately *siblings*, so a
 * guard about the project root can't be satisfied by the home-dir guard.
 */
describe("registry file handling", () => {
  let home: string;
  let workspace: string;
  let projectDir: string;
  const env = { ...process.env };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "codewiki-home-"));
    workspace = await mkdtemp(join(tmpdir(), "codewiki-work-"));
    projectDir = join(workspace, "repo");
    await mkdir(projectDir, { recursive: true });
  });

  afterEach(async () => {
    process.env.HOME = env.HOME;
    process.env.USERPROFILE = env.USERPROFILE;
    process.env.CODEWIKI_TARGET = env.CODEWIKI_TARGET;
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  /** A registry module bound to the throwaway home, bootstrapped on `target`. */
  async function freshRegistry(target: string): Promise<typeof import("./registry")> {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEWIKI_TARGET = target;
    vi.resetModules();
    return import("./registry");
  }

  const configPath = (): string => join(home, ".codewiki", "config.json");

  it("recovers from an unparseable registry instead of failing every request", async () => {
    // `loadRegistry` gates every render and every route, so a corrupt file must
    // degrade to a fresh registry (with the bad bytes kept), never rethrow.
    await mkdir(dirname(configPath()), { recursive: true });
    await writeFile(configPath(), '{ "projects": [ truncat', "utf8");

    const registry = await freshRegistry(projectDir);
    const loaded = await registry.loadRegistry();

    expect(loaded.currentPath).toBe(projectDir);
    const backups = (await readdir(dirname(configPath()))).filter((name) =>
      name.includes("config.json.corrupt-"),
    );
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await readFile(configPath(), "utf8"))).toMatchObject({
      currentPath: projectDir,
    });
  });

  it("composes concurrent mutations instead of silently dropping one", async () => {
    // Two review-queue Accepts land as two overlapping POSTs. Read-modify-write
    // without a critical section means both read the same snapshot and the
    // second write discards the first acceptance.
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();

    await Promise.all([
      registry.markPageReviewed(projectDir, "page-a"),
      registry.markPageReviewed(projectDir, "page-b"),
    ]);

    expect((await registry.getReviewedPageIds(projectDir)).sort()).toEqual([
      "page-a",
      "page-b",
    ]);
  });

  it("refuses an output path CodeWiki could not own outright", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();

    await expect(registry.setOutputPath(projectDir, projectDir)).rejects.toThrow(
      /project root/,
    );
    await expect(registry.setOutputPath(projectDir, workspace)).rejects.toThrow(
      /project root/,
    );
    await expect(registry.setOutputPath(projectDir, home)).rejects.toThrow(
      /home directory/,
    );
    await expect(
      registry.setOutputPath(projectDir, parse(projectDir).root),
    ).rejects.toThrow(/filesystem root/);

    // A directory CodeWiki can own is still accepted.
    const ok = join(workspace, "wikis", "repo");
    expect((await registry.setOutputPath(projectDir, ok)).outputPath).toBe(ok);
  });

  it("refuses to migrate a directory that does not hold a wiki", async () => {
    // `setOutputPath` is a records-only repoint with no ownership check, so a
    // mis-picked source tree can become the "wiki dir". Migrate moves the whole
    // directory, so it has to establish ownership from the contents first.
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const srcTree = join(workspace, "src-tree");
    await mkdir(srcTree, { recursive: true });
    await writeFile(join(srcTree, "package.json"), "{}", "utf8");
    await writeFile(join(srcTree, "index.ts"), "export {};", "utf8");
    await registry.setOutputPath(projectDir, srcTree);

    await expect(
      registry.migrateOutput(projectDir, join(workspace, "moved")),
    ).rejects.toThrow(/does not hold a CodeWiki wiki/);

    expect((await readdir(srcTree)).sort()).toEqual(["index.ts", "package.json"]);
    await expect(stat(join(workspace, "moved"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("still migrates a directory that does hold a wiki", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    await writeFile(join(wiki, "auth-flow.mdx"), "# Auth flow\n", "utf8");

    const dest = join(workspace, "wikis", "repo");
    expect((await registry.migrateOutput(projectDir, dest)).outputPath).toBe(dest);

    expect((await readdir(dest)).sort()).toEqual(["auth-flow.mdx", "index.json"]);
    await expect(stat(wiki)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
