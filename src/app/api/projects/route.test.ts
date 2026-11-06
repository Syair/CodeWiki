import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject, type EnrichedRegistry } from "@/lib/projects/registry";
import { migrateOutput } from "@/lib/wiki/store/wiki-dir-migration";
import { GET } from "./route";

/**
 * The project switcher enables "Migrate now" from the GET enrichment, so the
 * enrichment must say what the migration itself would accept: a directory it
 * would refuse is one the button must not offer.
 */

let home = "";
let repo = "";

beforeEach(async () => {
  home = await scratchDir("projects-route-home-");
  repo = await scratchDir("projects-route-repo-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  await addProject({ path: repo });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

async function migratable(): Promise<boolean> {
  const body = (await (await GET()).json()) as EnrichedRegistry;
  // The registry also seeds the server's own default project; read ours.
  const project = body.projects.find((p) => p.effectiveWikiDir === join(repo, ".codewiki"));
  if (!project) throw new Error(`project ${repo} not in ${JSON.stringify(body.projects)}`);
  return project.wikiMigratable;
}

describe("GET /api/projects migration gate", () => {
  it("does not offer to migrate a wiki dir the migration would refuse", async () => {
    // Non-empty, but not a wiki CodeWiki wrote: migrateOutput refuses it.
    await mkdir(join(repo, ".codewiki"));
    await writeFile(join(repo, ".codewiki", "notes.txt"), "mine", "utf8");

    expect(await migratable()).toBe(false);
    await expect(migrateOutput(repo, join(home, "elsewhere"))).rejects.toThrow(/does not hold a CodeWiki wiki/);
  });

  it("does not offer to migrate a wiki dir that does not exist yet", async () => {
    expect(await migratable()).toBe(false);
  });

  it("offers to migrate a wiki dir holding Pages", async () => {
    await mkdir(join(repo, ".codewiki"));
    await writeFile(join(repo, ".codewiki", "auth.mdx"), "---\ntitle: Auth\n---\n", "utf8");

    expect(await migratable()).toBe(true);
  });
});
