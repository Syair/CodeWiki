import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { scratchDir } from "@/test/scratch-dir";

/**
 * A throwaway `HOME` holding a registry in the format older CodeWiki versions
 * wrote, with `fields` on its one project record, plus a fresh module graph
 * bound to it: the user's real `~/.codewiki` is never read or written.
 */
export async function legacyRegistryHome(fields: Record<string, unknown>): Promise<{
  home: string;
  projectDir: string;
  configPath: string;
  cleanup: () => Promise<void>;
}> {
  const env = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEWIKI_TARGET: process.env.CODEWIKI_TARGET,
  };
  const home = await scratchDir("codewiki-home-");
  const workspace = await scratchDir("codewiki-work-");
  const projectDir = join(workspace, "repo");
  await mkdir(projectDir, { recursive: true });
  const configPath = join(home, ".codewiki", "config.json");
  await mkdir(join(home, ".codewiki"), { recursive: true });
  await writeFile(
    configPath,
    JSON.stringify({
      projects: [{ path: projectDir, name: "repo", addedAt: "2026-01-01T00:00:00.000Z", ...fields }],
      currentPath: projectDir,
    }),
    "utf8",
  );
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEWIKI_TARGET = projectDir;
  vi.resetModules();
  return {
    home,
    projectDir,
    configPath,
    cleanup: async () => {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(home, { recursive: true, force: true });
      await rm(workspace, { recursive: true, force: true });
    },
  };
}
