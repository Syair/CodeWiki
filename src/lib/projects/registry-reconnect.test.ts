import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const CLOUD_ID = "12345678-1234-4234-9234-123456789abc";
const roots: string[] = [];
const originalConfigDir = process.env.CODEWIKI_CONFIG_DIR;
const originalTarget = process.env.CODEWIKI_TARGET;

async function freshRegistry(configDir: string, target: string) {
  process.env.CODEWIKI_CONFIG_DIR = configDir;
  process.env.CODEWIKI_TARGET = target;
  vi.resetModules();
  return import("./registry");
}

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.CODEWIKI_CONFIG_DIR;
  else process.env.CODEWIKI_CONFIG_DIR = originalConfigDir;
  if (originalTarget === undefined) delete process.env.CODEWIKI_TARGET;
  else process.env.CODEWIKI_TARGET = originalTarget;
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("reconnectCloudProject", () => {
  it("moves one binding to independent paths without duplicating Cloud identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "cloud-reconnect-"));
    roots.push(root);
    const oldSource = join(root, "old-source");
    const oldWiki = join(root, "wiki-in-another-repo");
    const movedSource = join(root, "moved-source");
    const movedWiki = join(root, "wiki-outside-git");
    await Promise.all([oldSource, oldWiki, movedSource, movedWiki].map((path) => mkdir(path, { recursive: true })));
    const registry = await freshRegistry(join(root, "machine-a-config"), oldSource);
    await registry.addProject({ path: oldSource, outputPath: oldWiki });
    await registry.setCloudProjectBinding(oldSource, CLOUD_ID);

    const reconnected = await registry.reconnectCloudProject({
      cloudProjectId: CLOUD_ID,
      sourceRoot: movedSource,
      wikiDir: movedWiki,
    });
    expect(reconnected).toMatchObject({
      path: movedSource,
      outputPath: movedWiki,
      cloudProjectId: CLOUD_ID,
    });
    const stored = await registry.loadRegistry();
    expect(stored.projects.filter((project) => project.cloudProjectId === CLOUD_ID)).toHaveLength(1);
    expect(stored.currentPath).toBe(movedSource);
  });

  it("reconnects the same project on a second machine with different paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "cloud-reconnect-second-"));
    roots.push(root);
    const source = join(root, "machine-b-source");
    const wiki = join(source, ".codewiki");
    await mkdir(wiki, { recursive: true });
    const registry = await freshRegistry(join(root, "machine-b-config"), source);
    const reconnected = await registry.reconnectCloudProject({
      cloudProjectId: CLOUD_ID,
      sourceRoot: source,
      wikiDir: wiki,
    });
    expect(reconnected.cloudProjectId).toBe(CLOUD_ID);
    expect(reconnected.outputPath).toBeUndefined();
    expect((await registry.loadRegistry()).projects).toHaveLength(1);
  });
});
