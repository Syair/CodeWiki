import { beforeEach, describe, expect, it, vi } from "vitest";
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

import { resolveAppWikiTarget } from "./target";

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
