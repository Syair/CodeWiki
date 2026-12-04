import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureUrl } from "@/lib/wiki/placement/reader-url";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { foreignKey } from "@/lib/wiki/reader/feature-view-model";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { foreignFeatureCheck, resolveCrossProjectLinks } from "./hand-overs";

/**
 * A real registry and workspaces file in a scratch home, and two registered
 * checkouts, `web` and `api`, each with its own Feature map on disk.
 */
describe("hand-overs across the members of a Workspace", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-hand-overs-");
    const home = join(scratch, "home");
    await mkdir(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  async function member(name: string): Promise<{ path: string; wikiDir: string; projectId: ProjectId }> {
    const path = join(scratch, "work", name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await addProject({ path, name });
    const minted = await establishProjectId(wikiDir, { authority: "human", request: { kind: "init" } });
    if (minted.status !== "minted") throw new Error(minted.status);
    return { path, wikiDir, projectId: minted.id };
  }

  const writeMap = (wikiDir: string, map: FeatureMap) => writeFile(featureMapPath(wikiDir), serializeFeatureMap(map), "utf8");

  /** `web`'s "Log in" hands over to `api`'s "Issue a session"; `api` retired "Old token" for it. */
  async function shop() {
    const web = await member("web");
    const api = await member("api");
    const session = testFeature("Issue a session");
    const retiredId = newFeatureId();
    const apiMap: FeatureMap = {
      ...testMap([session]),
      retiredFeatures: [{ featureId: retiredId, name: "Old token", successors: [session.featureId] }],
    } as FeatureMap;
    const logIn = testFeature("Log in");
    logIn.handsOverTo = [{ projectId: api.projectId, featureId: session.featureId }];
    const webMap = testMap([logIn]);
    await writeMap(api.wikiDir, apiMap);
    await writeMap(web.wikiDir, webMap);
    return { web, api, session, retiredId, logIn, webMap, apiMap };
  }

  it("finds the target in the other project's map, and says where the target is reached from", async () => {
    const { web, api, session, logIn, webMap, apiMap } = await shop();
    await createWorkspace({ name: "Shop", members: [web.path, api.path], location: join(scratch, "shop-workspace") });

    const forward = await resolveCrossProjectLinks(webMap, { cwd: web.path, projectId: web.projectId });
    expect(forward.targets[foreignKey(api.projectId, session.featureId)]).toEqual({
      state: "live",
      projectName: "api",
      name: "Issue a session",
      url: featureUrl(api.projectId, session),
    });

    const back = await resolveCrossProjectLinks(apiMap, { cwd: api.path, projectId: api.projectId });
    expect(back.reachedFrom).toEqual({
      [session.featureId]: [{ projectName: "web", name: "Log in", url: featureUrl(web.projectId, logIn) }],
    });
    // The Workspace whose Feature map shows its Features, for the reader's link to it.
    expect(back.workspaces).toEqual([{ id: expect.any(String), name: "Shop" }]);
  });

  it("derives no “reached from” outside a Workspace: the registry alone relates no two projects", async () => {
    const { api, apiMap } = await shop();

    const links = await resolveCrossProjectLinks(apiMap, { cwd: api.path, projectId: api.projectId });
    expect(links.reachedFrom).toEqual({});
    expect(links.workspaces).toEqual([]);
  });

  it("names a retired target with what took its place, and one no checkout here holds as a gap", async () => {
    const { web, api, retiredId, session } = await shop();
    const stranger = `01M7E2E${"0".repeat(18)}Z` as ProjectId;
    const logIn = testFeature("Log in");
    logIn.handsOverTo = [
      { projectId: api.projectId, featureId: retiredId },
      { projectId: stranger, featureId: session.featureId },
    ];

    const { targets } = await resolveCrossProjectLinks(testMap([logIn]), { cwd: web.path, projectId: web.projectId });

    expect(targets[foreignKey(api.projectId, retiredId)]).toEqual({
      state: "retired",
      projectName: "api",
      name: "Old token",
      successors: [{ name: "Issue a session", url: featureUrl(api.projectId, session) }],
    });
    expect(targets[foreignKey(stranger, session.featureId)]).toEqual({ state: "unregistered" });
  });

  it("checks a hand-over for the Map integrator: held, retired, missing, or unchecked where it cannot look", async () => {
    const { api, session, retiredId } = await shop();
    const check = foreignFeatureCheck();

    expect(await check(api.projectId, session.featureId)).toBe("held");
    expect(await check(api.projectId, retiredId)).toBe("retired");
    expect(await check(api.projectId, newFeatureId())).toBe("missing");
    expect(await check(`01M7E2E${"0".repeat(18)}Z` as ProjectId, session.featureId)).toBe("unchecked");
  });
});
