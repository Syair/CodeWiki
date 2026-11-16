import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { withWikiWriteOrBusy } from "./write-lock";
import { acquireCrossProcessLock, releaseCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { wikiWriteLockDir } from "./layout";

/**
 * Migrate moves a whole directory and repoints the registry in one
 * transaction. Each case points `HOME`/`USERPROFILE` at a throwaway directory
 * and re-imports both modules, so the user's real `~/.codewiki/config.json` is
 * never read or written.
 */
describe("wiki directory migration", () => {
  let home: string;
  let workspace: string;
  let projectDir: string;
  let migrateOutput: typeof import("./wiki-dir-migration").migrateOutput;
  const env = { ...process.env };

  beforeEach(async () => {
    home = await scratchDir("codewiki-home-");
    workspace = await scratchDir("codewiki-work-");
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
  async function freshRegistry(target: string): Promise<typeof import("@/lib/projects/registry")> {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEWIKI_TARGET = target;
    vi.resetModules();
    const registry = await import("@/lib/projects/registry");
    ({ migrateOutput } = await import("./wiki-dir-migration"));
    return registry;
  }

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
      migrateOutput(projectDir, join(workspace, "moved")),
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
    expect((await migrateOutput(projectDir, dest)).outputPath).toBe(dest);

    expect((await readdir(dest)).sort()).toEqual(["auth-flow.mdx", "index.json"]);
    await expect(stat(wiki)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("migrates a wiki holding its policy.json but no routing map yet", async () => {
    // `policy.json` is a committed wiki artifact, so a wiki whose
    // routing map has not been rebuilt yet is still a wiki CodeWiki owns.
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "auth-flow.mdx"), "# Auth flow\n", "utf8");
    await writeFile(join(wiki, "policy.json"), '{"trunk":"main"}', "utf8");

    const dest = join(workspace, "wikis", "repo");
    expect((await migrateOutput(projectDir, dest)).outputPath).toBe(dest);
    expect((await readdir(dest)).sort()).toEqual(["auth-flow.mdx", "policy.json"]);
  });

  it("migrates a wiki holding a Feature map but no routing map yet", async () => {
    // Ownership is read from the contents, and one name CodeWiki does not
    // write makes the directory someone else's. The Feature map is CodeWiki's.
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "auth-flow.mdx"), "# Auth flow\n", "utf8");
    await writeFile(join(wiki, "feature-map.json"), "{}", "utf8");

    const dest = join(workspace, "wikis", "repo");
    expect((await migrateOutput(projectDir, dest)).outputPath).toBe(dest);
    expect((await readdir(dest)).sort()).toEqual(["auth-flow.mdx", "feature-map.json"]);
  });

  it("allows an existing empty destination without merging into it", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "empty-destination");
    await mkdir(dest, { recursive: true });

    await expect(migrateOutput(projectDir, dest)).resolves.toMatchObject({
      outputPath: dest,
    });
    expect(await stat(dest)).toBeTruthy();
    await expect(stat(wiki)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls a same-filesystem move back when registry persistence fails", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "rollback");

    await expect(
      migrateOutput(projectDir, dest, {
        writeRegistry: async () => {
          throw new Error("registry unavailable");
        },
      }),
    ).rejects.toThrow("registry unavailable");

    expect(await stat(wiki)).toBeTruthy();
    await expect(stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await registry.loadRegistry()).projects[0].outputPath).toBeUndefined();
  });

  it("keeps source until registry commit on EXDEV and removes it after success", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "exdev");
    let firstRename = true;

    const result = await migrateOutput(projectDir, dest, {
      fs: {
        rename: async (from, to) => {
          if (firstRename && from === wiki && to === dest) {
            firstRename = false;
            const error = new Error("cross device") as NodeJS.ErrnoException;
            error.code = "EXDEV";
            throw error;
          }
          return rename(from, to);
        },
      },
    });

    expect(result.outputPath).toBe(dest);
    await expect(stat(wiki)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stat(dest)).toBeTruthy();
    expect((await registry.loadRegistry()).projects[0].outputPath).toBe(dest);
  });

  it("removes an EXDEV destination and restores the registry when commit fails", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "exdev-fail");
    let firstRename = true;

    await expect(
      migrateOutput(projectDir, dest, {
        fs: {
          rename: async (from, to) => {
            if (firstRename && from === wiki && to === dest) {
              firstRename = false;
              const error = new Error("cross device") as NodeJS.ErrnoException;
              error.code = "EXDEV";
              throw error;
            }
            return rename(from, to);
          },
        },
        writeRegistry: async () => {
          throw new Error("registry unavailable");
        },
      }),
    ).rejects.toThrow("registry unavailable");

    expect(await stat(wiki)).toBeTruthy();
    await expect(stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await registry.loadRegistry()).projects[0].outputPath).toBeUndefined();
  });

  it("keeps the destination authoritative when EXDEV tombstone cleanup fails", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "exdev-cleanup-fail");
    let firstRename = true;

    await expect(
      migrateOutput(projectDir, dest, {
        fs: {
          rename: async (from, to) => {
            if (firstRename && from === wiki && to === dest) {
              firstRename = false;
              const error = new Error("cross device") as NodeJS.ErrnoException;
              error.code = "EXDEV";
              throw error;
            }
            return rename(from, to);
          },
          rm: async (path, options) => {
            // `join`, not a literal "/": the tombstone sits beside the wiki dir
            // and on Windows that path is separated by backslashes, so a
            // hardcoded slash never matches and this fake silently stops
            // simulating the failure it exists to simulate.
            const tombstonePrefix = join(dirname(wiki), `.${basename(wiki)}.migration-`);
            if (String(path).startsWith(tombstonePrefix)) {
              throw new Error("tombstone busy");
            }
            return rm(path, options);
          },
        },
      }),
    ).resolves.toMatchObject({ outputPath: dest });

    await expect(stat(wiki)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stat(dest)).toBeTruthy();
    expect((await registry.loadRegistry()).projects[0].outputPath).toBe(dest);
    const siblings = await readdir(dirname(wiki));
    expect(siblings.some((name) => name.startsWith(`.${basename(wiki)}.migration-`))).toBe(
      true,
    );
  });

  it("blocks a normal migration behind an active generation lease", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "generation-barrier");

    const held = await withWikiWriteOrBusy(wiki, async () => {
      await expect(
        migrateOutput(projectDir, dest, { lockWaitMs: 40 }),
      ).rejects.toThrow(/generation is in progress/);
      await expect(stat(wiki)).resolves.toBeTruthy();
      await expect(stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
      return true;
    }, { waitMs: 100 });
    expect(held).toEqual({ ok: true, value: true });
  });

  it("blocks an EXDEV migration behind an active generation lease", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "generation-barrier-exdev");
    let attempted = false;

    const held = await withWikiWriteOrBusy(wiki, async () => {
      await expect(
        migrateOutput(projectDir, dest, {
          lockWaitMs: 40,
          fs: {
            rename: async () => {
              attempted = true;
              throw Object.assign(new Error("cross device"), { code: "EXDEV" });
            },
          },
        }),
      ).rejects.toThrow(/generation is in progress/);
      return true;
    }, { waitMs: 100 });

    expect(held).toEqual({ ok: true, value: true });
    expect(attempted).toBe(false);
    await expect(stat(wiki)).resolves.toBeTruthy();
    await expect(stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("holds the source lease through a normal rename and registry commit", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "migration-first");
    let entered!: () => void;
    const enteredRename = new Promise<void>((resolveEntered) => {
      entered = resolveEntered;
    });
    let release!: () => void;
    const releaseRename = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });

    const migration = migrateOutput(projectDir, dest, {
      fs: {
        rename: async (from, to) => {
          if (from === wiki && to === dest) {
            entered();
            await releaseRename;
          }
          return rename(from, to);
        },
      },
    });
    await enteredRename;
    const contender = await acquireCrossProcessLock(wikiWriteLockDir(wiki));
    expect(contender).toBeNull();
    release();
    await expect(migration).resolves.toMatchObject({ outputPath: dest });
    expect(await acquireCrossProcessLock(wikiWriteLockDir(dest))).not.toBeNull();
    await releaseCrossProcessLock(wikiWriteLockDir(dest));
  });

  it("holds the source lease through EXDEV install and registry commit", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "migration-first-exdev");
    let entered!: () => void;
    const enteredInstall = new Promise<void>((resolveEntered) => {
      entered = resolveEntered;
    });
    let release!: () => void;
    const releaseInstall = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    let first = true;

    const migration = migrateOutput(projectDir, dest, {
      fs: {
        rename: async (from, to) => {
          if (first && from === wiki && to === dest) {
            first = false;
            throw Object.assign(new Error("cross device"), { code: "EXDEV" });
          }
          if (to === dest && String(from).includes(".migration-")) {
            entered();
            await releaseInstall;
          }
          return rename(from, to);
        },
      },
    });
    await enteredInstall;
    const contender = await acquireCrossProcessLock(wikiWriteLockDir(wiki));
    expect(contender).toBeNull();
    release();
    await expect(migration).resolves.toMatchObject({ outputPath: dest });
    expect(await acquireCrossProcessLock(wikiWriteLockDir(dest))).not.toBeNull();
    await releaseCrossProcessLock(wikiWriteLockDir(dest));
  });
});
