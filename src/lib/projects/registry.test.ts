import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, parse, sep } from "node:path";
import { scratchDir } from "@/test/scratch-dir";

/**
 * The stateful half. The registry resolves `~/.codewiki` per call, so each
 * case points `HOME`/`USERPROFILE` at a throwaway directory — the user's real
 * `~/.codewiki/config.json` is never read or written. `home` and `workspace` are deliberately *siblings*, so a
 * guard about the project root can't be satisfied by the home-dir guard.
 */
describe("registry file handling", () => {
  let home: string;
  let workspace: string;
  let projectDir: string;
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
  async function freshRegistry(target: string): Promise<typeof import("./registry")> {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEWIKI_TARGET = target;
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
    // Two projects added from two tabs land as two overlapping POSTs.
    // Read-modify-write without a critical section means both read the same
    // snapshot and the second write discards the first project.
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();
    const a = join(workspace, "a");
    const b = join(workspace, "b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });

    await Promise.all([registry.addProject({ path: a }), registry.addProject({ path: b })]);

    expect((await registry.loadRegistry()).projects.map((p) => p.path).sort()).toEqual(
      [a, b, projectDir].sort(),
    );
  });

  it("starts a missing registry empty, whatever an earlier missing one went on to hold", async () => {
    // With no directory to bootstrap on, the first project is pushed onto the
    // empty registry itself; a second home must not inherit it.
    const registry = await freshRegistry(join(workspace, "not-a-directory"));
    await registry.addProject({ path: projectDir });

    const elsewhere = await scratchDir("codewiki-home-");
    try {
      process.env.HOME = elsewhere;
      process.env.USERPROFILE = elsewhere;
      expect((await registry.loadRegistry()).projects).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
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

  it("classifies each refusal as the caller's, so a transport can tell it from a fault", async () => {
    const registry = await freshRegistry(projectDir);
    await registry.loadRegistry();

    await expect(registry.setOutputPath(projectDir, "relative/wiki")).rejects.toMatchObject({
      outcome: "bad-request",
    });
    await expect(registry.setCurrentProject(join(workspace, "elsewhere"))).rejects.toMatchObject({
      outcome: "not-found",
    });
    await expect(registry.addProject({ path: join(workspace, "missing") })).rejects.toMatchObject({
      outcome: "bad-request",
    });
  });

  /**
   * A project's identity is a host filesystem path, and the same directory
   * reaches these functions spelled differently all the time — a trailing
   * separator from shell completion, a `..` from a script, a different case on
   * Windows/macOS. Under raw `===` each spelling became a *separate project*:
   * two entries for one directory, two wikis writing it, and per-user state
   * keyed on the project split between them.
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
        canonicalPath: expectedCanonical,
      });
      expect((await registry.addProject({ path: physical })).path).toBe(alias);
      expect((await registry.getProjectByPath(physical))?.path).toBe(alias);
      expect((await registry.loadRegistry()).projects).toHaveLength(1);

      const persisted = JSON.parse(await readFile(configPath(), "utf8"));
      expect(persisted.projects[0]).toMatchObject({
        path: alias,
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
        canonicalPath: expectedCanonical,
      });
      expect(JSON.parse(await readFile(configPath(), "utf8")).projects[0]).toMatchObject({
        path: projectDir,
        canonicalPath: expectedCanonical,
      });
    });

    it("folds an earlier version's displayPath copy into path and drops it", async () => {
      await mkdir(dirname(configPath()), { recursive: true });
      await writeFile(
        configPath(),
        JSON.stringify({
          projects: [
            {
              path: projectDir,
              displayPath: projectDir + sep,
              name: "repo",
              addedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          currentPath: projectDir,
        }),
        "utf8",
      );

      const registry = await freshRegistry(projectDir);
      expect((await registry.loadRegistry()).projects[0].path).toBe(projectDir);
      const persisted = JSON.parse(await readFile(configPath(), "utf8")).projects[0];
      expect(persisted.path).toBe(projectDir);
      expect(persisted).not.toHaveProperty("displayPath");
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
