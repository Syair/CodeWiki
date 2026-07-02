import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIKI_DIR } from "./read";
import type { Project } from "@/lib/projects/registry";

// Drive the registry from the test, keeping the real (pure) effectiveWikiDir.
const reg = vi.hoisted(() => ({
  current: null as Project | null,
  byPath: new Map<string, Project>(),
}));

vi.mock("@/lib/projects/registry", async (orig) => {
  const actual = await orig<typeof import("@/lib/projects/registry")>();
  return {
    ...actual,
    getCurrentProject: async () => reg.current,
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
  });

  it("honours a project's outputPath override (cwd override)", async () => {
    reg.byPath.set("/repo", project("/repo", "/wikis/repo"));
    const t = await resolveAppWikiTarget({ cwd: "/repo" });
    expect(t).toEqual({ cwd: "/repo", wikiDir: "/wikis/repo" });
  });

  it("falls back to in-repo .codewiki for a registered project without outputPath", async () => {
    reg.byPath.set("/repo", project("/repo"));
    const t = await resolveAppWikiTarget({ cwd: "/repo" });
    expect(t).toEqual({ cwd: "/repo", wikiDir: join("/repo", WIKI_DIR) });
  });

  it("falls back to in-repo .codewiki for an unregistered cwd", async () => {
    const t = await resolveAppWikiTarget({ cwd: "/unknown" });
    expect(t).toEqual({ cwd: "/unknown", wikiDir: join("/unknown", WIKI_DIR) });
  });

  it("uses the registry's current project when no cwd is given", async () => {
    reg.current = project("/cur", "/out/cur");
    reg.byPath.set("/cur", project("/cur", "/out/cur"));
    const t = await resolveAppWikiTarget();
    expect(t).toEqual({ cwd: "/cur", wikiDir: "/out/cur" });
  });
});

// The agent adapter bypasses the registry entirely (the mock above is inert for
// it) and hits the real filesystem to validate the wiki exists.
describe("resolveAgentWikiTarget", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "agent-target-"));
    delete process.env.CODEWIKI_TARGET;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    if (prevTarget === undefined) delete process.env.CODEWIKI_TARGET;
    else process.env.CODEWIKI_TARGET = prevTarget;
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

  it("bypasses the registry — wikiDir is always the in-repo .codewiki", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    const t = await resolveAgentWikiTarget(cwd);
    expect(t.wikiDir).toBe(join(cwd, WIKI_DIR));
  });
});
