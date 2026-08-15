import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, sep } from "node:path";
import { samePath } from "./registry";
import { loadReviewQueue } from "@/lib/catchup/load";
import {
  acquireExpandLock,
  releaseExpandLock,
  withExpandLock,
} from "../wiki/expand-lock";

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

  it("persists a bulk review identity snapshot for queue reloads", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wikiDir = join(projectDir, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    const existingId = "01J00000000000000000000000";
    await writeFile(
      join(wikiDir, "existing.mdx"),
      [
        "---",
        `id: ${existingId}`,
        "title: Existing",
        "type: flow",
        "provenance: direct",
        "generated_at_sha: old0000",
        "generated_at: 2026-06-01T00:00:00.000Z",
        "---",
        "",
        "# Existing",
        "",
      ].join("\n"),
      "utf8",
    );

    const marked = await registry.markReviewed(projectDir, "head0000");
    expect(marked.reviewQueueBaselineIds).toEqual([existingId]);

    const project = await registry.getProjectByPath(projectDir);
    expect(project?.reviewQueueBaselineIds).toEqual([existingId]);
    expect(
      await loadReviewQueue(wikiDir, undefined, project ?? undefined),
    ).toEqual([]);

    // A writer restamping the existing page remains out, while a genuinely
    // new identity enters even when its generated_at is older than the marker.
    await writeFile(
      join(wikiDir, "existing.mdx"),
      [
        "---",
        `id: ${existingId}`,
        "title: Existing revised",
        "type: flow",
        "provenance: direct",
        "generated_at_sha: new0000",
        "generated_at: 2026-07-01T00:00:00.000Z",
        "---",
        "",
        "# Existing revised",
        "",
      ].join("\n"),
      "utf8",
    );
    const newId = "01J00000000000000000000001";
    await writeFile(
      join(wikiDir, "new-page.mdx"),
      [
        "---",
        `id: ${newId}`,
        "title: New page",
        "type: flow",
        "provenance: direct",
        "generated_at_sha: old0000",
        "generated_at: 2026-05-01T00:00:00.000Z",
        "---",
        "",
        "# New page",
        "",
      ].join("\n"),
      "utf8",
    );
    const refreshed = await registry.getProjectByPath(projectDir);
    expect(
      (await loadReviewQueue(wikiDir, undefined, refreshed ?? undefined)).map(
        (item) => item.id,
      ),
    ).toEqual([newId]);

    // Deleting and recreating the same slug mints a new identity, so the
    // recreated page is a genuine post-baseline creation.
    await rm(join(wikiDir, "existing.mdx"));
    const recreatedId = "01J00000000000000000000002";
    await writeFile(
      join(wikiDir, "existing.mdx"),
      [
        "---",
        `id: ${recreatedId}`,
        "title: Existing recreated",
        "type: flow",
        "provenance: direct",
        "generated_at_sha: old0000",
        "generated_at: 2026-05-01T00:00:00.000Z",
        "---",
        "",
        "# Existing recreated",
        "",
      ].join("\n"),
      "utf8",
    );
    const afterRecreate = await registry.getProjectByPath(projectDir);
    expect(
      (await loadReviewQueue(wikiDir, undefined, afterRecreate ?? undefined))
        .map((item) => item.id)
        .sort(),
    ).toEqual([newId, recreatedId].sort());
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

  it("allows an existing empty destination without merging into it", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const wiki = join(projectDir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    await writeFile(join(wiki, "index.json"), '{"version":1,"pages":[]}', "utf8");
    const dest = join(workspace, "wikis", "empty-destination");
    await mkdir(dest, { recursive: true });

    await expect(registry.migrateOutput(projectDir, dest)).resolves.toMatchObject({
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
      registry.migrateOutput(projectDir, dest, {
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

    const result = await registry.migrateOutput(projectDir, dest, {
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
      registry.migrateOutput(projectDir, dest, {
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
      registry.migrateOutput(projectDir, dest, {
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

    const held = await withExpandLock(wiki, async () => {
      await expect(
        registry.migrateOutput(projectDir, dest, { lockWaitMs: 40 }),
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

    const held = await withExpandLock(wiki, async () => {
      await expect(
        registry.migrateOutput(projectDir, dest, {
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

    const migration = registry.migrateOutput(projectDir, dest, {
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
    const contender = await acquireExpandLock(wiki);
    expect(contender).toBeNull();
    release();
    await expect(migration).resolves.toMatchObject({ outputPath: dest });
    expect(await acquireExpandLock(dest)).not.toBeNull();
    await releaseExpandLock(dest);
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

    const migration = registry.migrateOutput(projectDir, dest, {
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
    const contender = await acquireExpandLock(wiki);
    expect(contender).toBeNull();
    release();
    await expect(migration).resolves.toMatchObject({ outputPath: dest });
    expect(await acquireExpandLock(dest)).not.toBeNull();
    await releaseExpandLock(dest);
  });

  /**
   * A project's identity is a host filesystem path, and the same directory
   * reaches these functions spelled differently all the time — a trailing
   * separator from shell completion, a `..` from a script, a different case on
   * Windows/macOS. Under raw `===` each spelling became a *separate project*:
   * two entries for one directory, two wikis writing it, and per-user state
   * (catch-up baseline, reviewed pages, planning decisions) split between them.
   */
  describe("project path identity", () => {
    /** Spellings of `projectDir` that name the same directory on any platform. */
    const aliases = (p: string): string[] => [
      p + sep,
      join(p, "sub", ".."),
      p.split(sep).join("/"),
    ];

    it("does not register a second project for another spelling of one directory", async () => {
      const registry = await freshRegistry(projectDir);
      await registry.loadRegistry();

      for (const alias of aliases(projectDir)) {
        expect((await registry.addProject({ path: alias })).path).toBe(projectDir);
      }

      expect((await registry.loadRegistry()).projects).toHaveLength(1);
    });

    it("stores a normalized path even when the caller supplies a messy one", async () => {
      const registry = await freshRegistry(projectDir);
      await registry.loadRegistry();
      const other = join(workspace, "other");
      await mkdir(other, { recursive: true });

      const added = await registry.addProject({ path: join(other, "sub", "..") + sep });

      expect(added.path).toBe(other);
      // basename() ran on the normalized path, so the name isn't "" or "..".
      expect(added.name).toBe("other");
    });

    it("dedupes a real path and a symlink or junction under one canonical identity", async () => {
      const physical = join(workspace, "physical-repo");
      const alias = join(workspace, "repo-alias");
      await mkdir(physical, { recursive: true });
      await symlink(physical, alias, process.platform === "win32" ? "junction" : "dir");

      const registry = await freshRegistry(alias);
      const first = await registry.loadRegistry();
      const project = first.projects[0];
      const physicalPath = await realpath(physical);
      const expectedCanonical =
        process.platform === "win32" || process.platform === "darwin"
          ? physicalPath.toLowerCase()
          : physicalPath;

      expect(project).toMatchObject({
        path: alias,
        displayPath: alias,
        canonicalPath: expectedCanonical,
      });
      expect((await registry.addProject({ path: physical })).path).toBe(alias);
      expect((await registry.getProjectByPath(physical))?.path).toBe(alias);
      expect((await registry.loadRegistry()).projects).toHaveLength(1);

      const persisted = JSON.parse(await readFile(configPath(), "utf8"));
      expect(persisted.projects[0]).toMatchObject({
        displayPath: alias,
        canonicalPath: expectedCanonical,
      });
    });

    it("writes explicit identity fields when loading a legacy registry", async () => {
      await mkdir(dirname(configPath()), { recursive: true });
      await writeFile(
        configPath(),
        JSON.stringify({
          projects: [
            {
              path: projectDir,
              name: "repo",
              addedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          currentPath: projectDir + sep,
        }),
        "utf8",
      );

      const registry = await freshRegistry(projectDir);
      const loaded = await registry.loadRegistry();
      const physicalPath = await realpath(projectDir);
      const expectedCanonical =
        process.platform === "win32" || process.platform === "darwin"
          ? physicalPath.toLowerCase()
          : physicalPath;

      expect(loaded.currentPath).toBe(projectDir);
      expect(loaded.projects[0]).toMatchObject({
        path: projectDir,
        displayPath: projectDir,
        canonicalPath: expectedCanonical,
      });
      expect(JSON.parse(await readFile(configPath(), "utf8")).projects[0]).toMatchObject({
        displayPath: projectDir,
        canonicalPath: expectedCanonical,
      });
    });

    it("reads back per-user state written under a different spelling", async () => {
      const registry = await freshRegistry(projectDir);
      await registry.loadRegistry();

      await registry.markPageReviewed(projectDir + sep, "page-a");
      expect(await registry.getReviewedPageIds(projectDir)).toEqual(["page-a"]);

      await registry.markReviewed(join(projectDir, "sub", ".."), "abc123");
      expect((await registry.getProjectByPath(projectDir))?.lastReviewedSha).toBe(
        "abc123",
      );
      // …and the documented coupling still fires: advancing the baseline clears
      // the granular set, even though the two calls spelled the path differently.
      expect(await registry.getReviewedPageIds(projectDir)).toEqual([]);
    });

    it("normalizes currentPath to the stored spelling", async () => {
      // The switcher compares `projects[].path === currentPath` in the browser,
      // where there is no samePath to lean on, so the registry has to hand it a
      // currentPath that matches an entry exactly.
      const registry = await freshRegistry(projectDir);
      await registry.loadRegistry();

      await registry.setCurrentProject(projectDir + sep);
      const reg = await registry.loadRegistry();

      expect(reg.currentPath).toBe(projectDir);
      expect(reg.projects.map((p) => p.path)).toContain(reg.currentPath);
    });

    it("removes a project addressed by another spelling", async () => {
      const registry = await freshRegistry(projectDir);
      await registry.loadRegistry();
      // A second project so the registry stays non-empty — emptying it would
      // just re-bootstrap projectDir from CODEWIKI_TARGET on the next load.
      const other = join(workspace, "other");
      await mkdir(other, { recursive: true });
      await registry.addProject({ path: other });

      await registry.removeProject(projectDir + sep);

      const reg = await registry.loadRegistry();
      expect(reg.projects.map((p) => p.path)).toEqual([other]);
      expect(reg.currentPath).toBe(other);
    });

    it("dedupes a case-variant path where the filesystem would", async () => {
      // Only meaningful where the OS itself is case-insensitive: elsewhere the
      // upper-cased directory genuinely doesn't exist, and addProject rejects it
      // at the stat() guard long before identity matters.
      const caseInsensitive =
        process.platform === "win32" || process.platform === "darwin";
      const registry = await freshRegistry(projectDir);
      await registry.loadRegistry();
      const shouted = projectDir.toUpperCase();

      if (caseInsensitive) {
        expect((await registry.addProject({ path: shouted })).path).toBe(projectDir);
        expect((await registry.loadRegistry()).projects).toHaveLength(1);
      } else {
        await expect(registry.addProject({ path: shouted })).rejects.toThrow(
          /not a directory/,
        );
      }
    });
  });
});
