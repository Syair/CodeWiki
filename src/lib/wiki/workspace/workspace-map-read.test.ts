import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, getProjectByPath } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { NO_DOMAIN } from "@/lib/wiki/feature-map/layers";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readWorkspaceMap } from "./workspace-map-read";
import { domainNodeId, featureNodeId, frameNodeId, noteNodeId } from "./workspace-map";

/**
 * A real registry in a scratch home: `web` hands over to `api`, each with its
 * own Feature map on disk; `worker` has no wiki.
 */
describe("readWorkspaceMap", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-workspace-map-");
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

  async function checkout(name: string, wiki: boolean) {
    const path = join(scratch, "work", name);
    await mkdir(path, { recursive: true });
    await addProject({ path, name });
    const wikiDir = join(path, WIKI_DIR);
    let projectId: ProjectId | null = null;
    if (wiki) {
      await mkdir(wikiDir, { recursive: true });
      const minted = await establishProjectId(wikiDir, { authority: "human", request: { kind: "init" } });
      if (minted.status !== "minted") throw new Error(minted.status);
      projectId = minted.id;
    }
    const project = (await getProjectByPath(path))!;
    const member: ResolvedMember = { identity: project.canonicalPath ?? path, project };
    return { wikiDir, projectId, member };
  }

  const writeMap = (wikiDir: string, map: FeatureMap) => writeFile(featureMapPath(wikiDir), serializeFeatureMap(map), "utf8");

  async function shop() {
    const api = await checkout("api", true);
    const web = await checkout("web", true);
    const worker = await checkout("worker", false);
    const session = testFeature("Issue a session");
    await writeMap(api.wikiDir, testMap([session]));
    const logIn = testFeature("Log in");
    logIn.handsOverTo = [{ projectId: api.projectId!, featureId: session.featureId }];
    await writeMap(web.wikiDir, testMap([logIn]));
    return { api, web, worker, session, logIn, members: [web.member, api.member, worker.member] };
  }

  it("lays out each member as a frame, a hand-over across two frames, and a member it cannot draw as a note", async () => {
    const { api, web, worker, members } = await shop();
    const view = await readWorkspaceMap(members, { member: null, domain: null, feature: null });
    if (view.level !== "workspace") throw new Error(view.level);

    expect(view.laid.flow.frames.map((frame) => [frame.name, frame.domains.length, frame.note])).toEqual([
      ["web", 1, null],
      ["api", 1, null],
      ["worker", 0, expect.stringContaining("No wiki generated yet")],
    ]);
    const { boxes, arrows } = view.laid.layout;
    for (const member of [web, api, worker]) expect(boxes[frameNodeId(member.member.identity)]).toBeDefined();
    expect(boxes[noteNodeId(worker.member.identity)]).toBeDefined();
    const [across] = view.laid.flow.arrows;
    expect(across).toMatchObject({
      from: domainNodeId(web.projectId!, NO_DOMAIN),
      to: domainNodeId(api.projectId!, NO_DOMAIN),
      acrossMembers: true,
    });
    expect(arrows[across!.id]!.points.length).toBeGreaterThanOrEqual(2);
  });

  it("lays out a selected Feature's level, the arrow to another member labelled with the Feature there", async () => {
    const { api, web, logIn, members } = await shop();
    const view = await readWorkspaceMap(members, { member: web.projectId, domain: null, feature: logIn.featureId });
    if (view.level !== "domain") throw new Error(view.level);

    expect(view.selection?.feature.name).toBe("Log in");
    expect(view.laid.flow.others.map((other) => other.memberName)).toEqual(["api"]);
    const [arrow] = view.laid.flow.arrows;
    expect(arrow!.from).toBe(featureNodeId(web.projectId!, logIn.featureId));
    expect(arrow!.to).toBe(domainNodeId(api.projectId!, NO_DOMAIN));
    expect(view.laid.labels[arrow!.id]).toBe("Issue a session");
    expect(view.laid.layout.boxes[arrow!.from]).toBeDefined();
  });
});
