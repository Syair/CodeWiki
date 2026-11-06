import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { WIKI_DIR } from "./layout";
import type { Project } from "@/lib/projects/registry";
import { scratchDir } from "@/test/scratch-dir";

// Drive the registry from the test, keeping the real (pure) effectiveWikiDir.
const reg = vi.hoisted(() => ({
  current: null as Project | null,
  byPath: new Map<string, Project>(),
}));
const registry = vi.hoisted(() => ({
  getCurrentProject: vi.fn(),
}));

vi.mock("@/lib/projects/registry", async (orig) => {
  const actual = await orig<typeof import("@/lib/projects/registry")>();
  return {
    ...actual,
    getCurrentProject: registry.getCurrentProject,
    getProjectByPath: async (p: string) => reg.byPath.get(p) ?? null,
  };
});

import { resolveAppWikiTarget, resolveAgentWikiTarget, WikiNotGeneratedError } from "./target";

const project = (path: string, outputPath?: string): Project => ({
  path,
  name: "p",
  addedAt: "2026-01-01T00:00:00.000Z",
  ...(outputPath ? { outputPath } : {}),
});

describe("resolveAppWikiTarget", () => {
  beforeEach(() => {
    reg.current = null;
    reg.byPath.clear();
    registry.getCurrentProject.mockReset().mockImplementation(async () => reg.current);
  });

  it("honours the current project's outputPath override", async () => {
    reg.current = project("/repo", "/wikis/repo");
    const t = await resolveAppWikiTarget();
    expect(t).toEqual({ cwd: "/repo", wikiDir: "/wikis/repo" });
  });

  it("falls back to in-repo .codewiki for a current project without outputPath", async () => {
    reg.current = project("/repo");
    const t = await resolveAppWikiTarget();
    expect(t).toEqual({ cwd: "/repo", wikiDir: join("/repo", WIKI_DIR) });
  });

  it("falls back to CODEWIKI_TARGET's in-repo .codewiki with no current project", async () => {
    const previous = process.env.CODEWIKI_TARGET;
    process.env.CODEWIKI_TARGET = "/unknown";
    try {
      const t = await resolveAppWikiTarget();
      expect(t).toEqual({ cwd: "/unknown", wikiDir: join("/unknown", WIKI_DIR) });
    } finally {
      if (previous === undefined) delete process.env.CODEWIKI_TARGET;
      else process.env.CODEWIKI_TARGET = previous;
    }
  });

  it("keeps one frozen project snapshot when the global selection switches during resolution", async () => {
    const projectA = project("/project-a", "/wikis/a");
    const projectB = project("/project-b", "/wikis/b");
    reg.current = projectA;
    registry.getCurrentProject.mockImplementationOnce(async () => {
      const snapshot = reg.current;
      await Promise.resolve();
      reg.current = projectB;
      return snapshot;
    });

    const target = await resolveAppWikiTarget();

    expect(target.cwd).toBe("/project-a");
    expect(target.wikiDir).toBe("/wikis/a");
    expect(target.project?.path).toBe("/project-a");
    expect(registry.getCurrentProject).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target.project)).toBe(true);
  });
});

// The agent adapter bypasses the registry entirely (the mock above is inert for
// it) and hits the real filesystem to validate the wiki exists.
describe("resolveAgentWikiTarget", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;
  const prevWikiDir = process.env.CODEWIKI_WIKI_DIR;

  beforeEach(async () => {
    cwd = await scratchDir("agent-target-");
    delete process.env.CODEWIKI_TARGET;
    delete process.env.CODEWIKI_WIKI_DIR;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    if (prevTarget === undefined) delete process.env.CODEWIKI_TARGET;
    else process.env.CODEWIKI_TARGET = prevTarget;
    if (prevWikiDir === undefined) delete process.env.CODEWIKI_WIKI_DIR;
    else process.env.CODEWIKI_WIKI_DIR = prevWikiDir;
  });

  it("resolves cwd + the in-repo wikiDir when .codewiki exists", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    const t = await resolveAgentWikiTarget(cwd);
    expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
  });

  it("throws WikiNotGeneratedError when .codewiki is missing", async () => {
    await expect(resolveAgentWikiTarget(cwd)).rejects.toBeInstanceOf(
      WikiNotGeneratedError,
    );
  });

  it("falls back to CODEWIKI_TARGET when no callCwd is given", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    process.env.CODEWIKI_TARGET = cwd;
    const t = await resolveAgentWikiTarget();
    expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
  });

  it("bypasses the registry and defaults wikiDir to the in-repo .codewiki", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    // A registered project at this very path, with an outputPath, and as the
    // current selection: the agent adapter must read none of it.
    const registered = project(cwd, join(cwd, "..", "registered-wiki"));
    reg.byPath.set(cwd, registered);
    registry.getCurrentProject.mockResolvedValue(registered);
    try {
      const t = await resolveAgentWikiTarget(cwd);
      expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
      process.env.CODEWIKI_TARGET = cwd;
      await expect(resolveAgentWikiTarget()).resolves.toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
    } finally {
      reg.byPath.clear();
      registry.getCurrentProject.mockReset();
    }
  });

  it("resolves an absolute out-of-repo wiki from the paired env configuration", async () => {
    const wikiDir = await scratchDir("agent-wiki-");
    try {
      process.env.CODEWIKI_TARGET = cwd;
      process.env.CODEWIKI_WIKI_DIR = wikiDir;
      await expect(resolveAgentWikiTarget()).resolves.toEqual({ cwd, wikiDir });
      await expect(resolveAgentWikiTarget(cwd)).resolves.toEqual({ cwd, wikiDir });
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("requires CODEWIKI_WIKI_DIR to be paired with CODEWIKI_TARGET", async () => {
    process.env.CODEWIKI_WIKI_DIR = cwd;
    await expect(resolveAgentWikiTarget()).rejects.toThrow(
      "must be paired with CODEWIKI_TARGET",
    );
  });

  it("requires both configured paths to be absolute", async () => {
    process.env.CODEWIKI_TARGET = cwd;
    process.env.CODEWIKI_WIKI_DIR = "relative-wiki";
    await expect(resolveAgentWikiTarget()).rejects.toThrow(
      "must both be absolute paths",
    );
  });

  it("rejects a per-call cwd that would cross the configured target pair", async () => {
    const wikiDir = await scratchDir("agent-wiki-");
    const other = await scratchDir("agent-other-");
    try {
      process.env.CODEWIKI_TARGET = cwd;
      process.env.CODEWIKI_WIKI_DIR = wikiDir;
      await expect(resolveAgentWikiTarget(other)).rejects.toThrow(
        "does not match CODEWIKI_TARGET",
      );
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  it("refuses a CODEWIKI_WIKI_DIR that is CODEWIKI_TARGET or contains it", async () => {
    // Mirrors the registry's outputPath guard (ADR-0023): the source root
    // would otherwise read as the wiki's own in-repo shape (ADR-0059).
    const repo = join(cwd, "repo");
    await mkdir(join(repo, WIKI_DIR), { recursive: true });
    process.env.CODEWIKI_TARGET = repo;
    const spellings = [repo, cwd, join(repo, "..")];
    if (process.platform === "win32") spellings.push(repo.toUpperCase());
    for (const wikiDir of spellings) {
      process.env.CODEWIKI_WIKI_DIR = wikiDir;
      await expect(resolveAgentWikiTarget(), wikiDir).rejects.toThrow(
        `is CODEWIKI_TARGET ${repo} or contains it`,
      );
    }

    // Inside the source root is still a wiki dir CodeWiki can own.
    process.env.CODEWIKI_WIKI_DIR = join(repo, WIKI_DIR);
    await expect(resolveAgentWikiTarget()).resolves.toEqual({
      cwd: repo,
      wikiDir: join(repo, WIKI_DIR),
    });
  });

  it("names the external wiki path and its source when it is missing", async () => {
    const missing = join(cwd, "missing-wiki");
    process.env.CODEWIKI_TARGET = cwd;
    process.env.CODEWIKI_WIKI_DIR = missing;
    await expect(resolveAgentWikiTarget()).rejects.toThrow(
      `wiki directory ${missing} (from CODEWIKI_WIKI_DIR)`,
    );
  });
});
