import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath, WIKI_DIR, wikiPolicyPath } from "@/lib/wiki/store/layout";
import { bindProjectCheckout } from "@/lib/wiki/workspace/project-checkouts";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readImpactMembers } from "./members";

let root: string;

beforeEach(async () => {
  root = await scratchDir("impact-members-");
  const home = join(root, "home");
  await mkdir(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
  vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const PROJECT = parseProjectId("01M9QM0000000000000000000A")!;

async function checkout(name: string, features: string[]) {
  const path = join(root, name);
  const wikiDir = join(path, WIKI_DIR);
  await mkdir(wikiDir, { recursive: true });
  await addProject({ path, name });
  await writeFile(wikiPolicyPath(wikiDir), JSON.stringify({ project: { id: PROJECT } }));
  await writeFile(featureMapPath(wikiDir), serializeFeatureMap(testMap(features.map((feature) => testFeature(feature)))));
  return path;
}

describe("readImpactMembers (COD-309 review)", () => {
  // Workspace Ask's strict read of both checkouts queues behind Git-heavy suites on hosted Windows (5.06 s there, 0.1-0.2 s locally).
  it("lists a member's own Features even when its shared Project id opens another checkout, and links only the one it opens", { timeout: 15_000 }, async () => {
    const web = await checkout("Web", ["Check out", "Pay"]);
    const copy = await checkout("Copy", ["Copy's own Feature"]);
    const workspace = await createWorkspace({ name: "Shop", location: join(root, "workspace"), members: [web, copy] });
    await bindProjectCheckout(PROJECT, copy);

    const members = await readImpactMembers(workspace);
    const byName = new Map(members.map((member) => [member.name, member]));
    // Web is still analysed by its own impact id, with its own map's Features...
    expect(byName.get("Web")!.features.map(({ name }) => name)).toEqual(["Check out", "Pay"]);
    // ...but its id opens the copy here, so none of its targets is linked.
    expect(byName.get("Web")!.link).toBeNull();
    expect(byName.get("Web")!.note).toContain("does not open this checkout");
    expect(byName.get("Copy")!.features.map(({ name }) => name)).toEqual(["Copy's own Feature"]);
    expect(byName.get("Copy")!.link).toMatchObject({ projectId: PROJECT, checkout: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(members.map(({ id }) => id)).toEqual([expect.stringMatching(/^im_/), expect.stringMatching(/^im_/)]);
  });
});
