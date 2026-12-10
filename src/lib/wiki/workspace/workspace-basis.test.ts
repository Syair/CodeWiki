import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, moveWorkspace, updateWorkspace } from "@/lib/projects/workspaces";
import { pathIdentity } from "@/lib/util/path";
import { featureMapRevision } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readWorkspaceBasis } from "./workspace-basis";
import { NO_WORKSPACE_MAP } from "./workspace-map-file";
import { workspaceMapPath, workspaceMapRevision } from "./workspace-map-store";

describe("Workspace basis", () => {
  let root: string;
  let state: string;

  beforeEach(async () => {
    root = await scratchDir("codewiki-workspace-basis-");
    state = join(root, "home", ".codewiki");
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("USERPROFILE", join(root, "home"));
    vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function addMember(name: string) {
    const path = join(root, name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await addProject({ path });
    const minted = await establishProjectId(wikiDir, { authority: "human", request: { kind: "init" } });
    if (minted.status !== "minted") throw new Error(minted.status);
    return { path, wikiDir, projectId: minted.id };
  }

  it("reads ordered canonical member identities and exact map revisions without changing any bytes", async () => {
    const web = await addMember("web");
    const api = await addMember("api");
    const location = join(root, "saved");
    const workspace = await createWorkspace({ name: "Shop", members: [web.path, api.path], location });
    const featureText = serializeFeatureMap(testMap([testFeature("Place an order")]));
    // An older Workspace map is read through the normal migrations in memory.
    const workspaceText = '{ "schemaVersion": 1, "externals": [] }\r\n';
    const featurePath = featureMapPath(web.wikiDir);
    const mapPath = workspaceMapPath(location);
    await writeFile(featurePath, featureText);
    await writeFile(mapPath, workspaceText);
    const tracked = [featurePath, mapPath, join(location, "workspace.json"), join(state, "config.json"), join(state, "workspaces.json")];
    const before = await Promise.all(tracked.map((path) => readFile(path)));

    const basis = await readWorkspaceBasis(workspace.id);
    expect(basis).toEqual({
      workspaceId: workspace.id,
      definitionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      workspaceMapRevision: workspaceMapRevision(workspaceText),
      members: await Promise.all([web, api].map(async ({ path, wikiDir, projectId }, index) => ({
        identity: pathIdentity(await realpath(path)),
        status: "ok",
        projectId,
        cwd: await realpath(path),
        wikiDir: await realpath(wikiDir),
        featureMapRevision: index === 0 ? featureMapRevision(featureText) : NO_FEATURE_MAP,
      }))),
    });
    expect(await readWorkspaceBasis(workspace.id)).toEqual(basis);
    expect(await Promise.all(tracked.map((path) => readFile(path)))).toEqual(before);
    await expect(stat(featureMapPath(api.wikiDir))).rejects.toMatchObject({ code: "ENOENT" });

    await moveWorkspace(workspace.id, join(root, "moved"));
    expect(await readWorkspaceBasis(workspace.id)).toEqual(basis);
    await updateWorkspace(workspace.id, { name: "Renamed shop" });
    const renamed = await readWorkspaceBasis(workspace.id);
    expect(renamed.definitionFingerprint).not.toBe(basis.definitionFingerprint);
    expect(renamed).toEqual({ ...basis, definitionFingerprint: renamed.definitionFingerprint });
  });

  it("records a missing Workspace map and a missing registry member without creating either file", async () => {
    const web = await addMember("web");
    const location = join(root, "saved");
    const workspace = await createWorkspace({ name: "Shop", members: [web.path], location });
    const registryPath = join(state, "config.json");
    await rm(registryPath);
    vi.stubEnv("CODEWIKI_TARGET", web.path);

    expect(await readWorkspaceBasis(workspace.id)).toMatchObject({
      workspaceMapRevision: NO_WORKSPACE_MAP,
      members: [{ identity: workspace.members[0], status: "unavailable", problems: [expect.stringContaining("No longer a registered project")] }],
    });
    for (const path of [registryPath, workspaceMapPath(location)]) {
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("retains changed map revisions and duplicate Project ids even when another member fact has a gap", async () => {
    const web = await addMember("web");
    const api = await addMember("api");
    const workspace = await createWorkspace({ name: "Shop", members: [web.path, api.path], location: join(root, "saved") });
    const path = featureMapPath(api.wikiDir);
    const corrupt = '{ "schemaVersion": 1, "features": [';
    await writeFile(path, corrupt);
    const initial = await readWorkspaceBasis(workspace.id);
    expect(initial.members[1]).toMatchObject({
      status: "unavailable", projectId: api.projectId, cwd: await realpath(api.path), wikiDir: await realpath(api.wikiDir),
      featureMapRevision: featureMapRevision(corrupt),
    });

    const policy = wikiPolicyPath(api.wikiDir);
    await writeFile(policy, await readFile(wikiPolicyPath(web.wikiDir)));
    const duplicate = await readWorkspaceBasis(workspace.id);
    expect(duplicate.members.map((member) => member.projectId)).toEqual([web.projectId, web.projectId]);
    expect(duplicate).not.toEqual(initial);

    const edit = corrupt + " ";
    await writeFile(path, edit);
    const revised = await readWorkspaceBasis(workspace.id);
    expect(revised.members[1]).toMatchObject({ status: "unavailable", featureMapRevision: featureMapRevision(edit) });
    expect(revised).not.toEqual(duplicate);

    const valid = serializeFeatureMap(testMap([testFeature("Place an order")]));
    await writeFile(path, valid);
    await rm(policy);
    const missingId = await readWorkspaceBasis(workspace.id);
    expect(missingId.members[1]).toMatchObject({ status: "unavailable", projectId: null, featureMapRevision: featureMapRevision(valid) });
    expect(await readFile(path, "utf8")).toBe(valid);
  });
});
