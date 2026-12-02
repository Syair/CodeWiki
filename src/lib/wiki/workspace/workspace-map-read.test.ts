import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, getProjectByPath } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readWorkspaceMap } from "./workspace-map-read";
import { aloneNodeId, featureNodeId, frameNodeId, noteNodeId } from "./workspace-map";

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

  async function checkout(name: string, wiki: boolean, files: Record<string, string> = {}) {
    const path = join(scratch, "work", name);
    await mkdir(path, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(path, file)), { recursive: true });
      await writeFile(join(path, file), text);
    }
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

  /** `web`'s "Log in" hands over to `api`'s "Issue a session", and its file requests the route that Feature's file serves. */
  async function shop() {
    const api = await checkout("api", true, { "src/app/api/session/route.ts": "export async function POST() {}\n" });
    const web = await checkout("web", true, { "src/login.ts": 'export const logIn = () => fetch("/api/session", { method: "POST" });\n' });
    const worker = await checkout("worker", false);
    const session = testFeature("Issue a session", { files: ["src/app/api/session/route.ts"] });
    const health = testFeature("Report health");
    await writeMap(api.wikiDir, testMap([session, health]));
    const logIn = testFeature("Log in", { files: ["src/login.ts"] });
    logIn.handsOverTo = [{ projectId: api.projectId!, featureId: session.featureId }];
    await writeMap(web.wikiDir, testMap([logIn]));
    return { api, web, worker, session, logIn, members: [web.member, api.member, worker.member] };
  }

  it("lays out each member as a frame of its Features, a hand-over from one Feature to another across frames", async () => {
    const { api, web, worker, session, logIn, members } = await shop();
    const view = await readWorkspaceMap(members, { member: null, feature: null });

    expect(view.selection).toBeNull();
    expect(view.laid.flow.frames.map((frame) => [frame.name, frame.features.length, frame.alone.length, frame.note])).toEqual([
      ["web", 1, 0, null],
      ["api", 1, 1, null],
      ["worker", 0, 0, expect.stringContaining("No wiki generated yet")],
    ]);
    const { boxes, arrows } = view.laid.layout;
    for (const member of [web, api, worker]) expect(boxes[frameNodeId(member.member.identity)]).toBeDefined();
    expect(boxes[noteNodeId(worker.member.identity)]).toBeDefined();
    expect(boxes[aloneNodeId(api.member.identity)]).toBeDefined();
    const across = view.laid.flow.arrows.find((arrow) => arrow.kind === "hand-over");
    expect(across).toMatchObject({
      from: featureNodeId(web.projectId!, logIn.featureId),
      to: featureNodeId(api.projectId!, session.featureId),
      acrossMembers: true,
    });
    // Each Feature's box sits inside its member's frame, below the frame's title.
    const frame = boxes[frameNodeId(web.member.identity)]!;
    const box = boxes[across!.from]!;
    expect(box.x).toBeGreaterThanOrEqual(frame.x);
    expect(box.y).toBeGreaterThan(frame.y);
    expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
    expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
    // Out of the side of one Feature's box, into the facing side of the other's.
    const points = arrows[across!.id]!.points;
    const [from, to] = [boxes[across!.from]!, boxes[across!.to]!];
    expect(points[0]!.x).toBe(from.x + from.width);
    expect(points.at(-1)!.x).toBe(to.x);
  });

  it("draws the request one member's Feature makes of another's route as a call between the two Features", async () => {
    const { api, web, session, logIn, members } = await shop();
    const view = await readWorkspaceMap(members, { member: null, feature: null });

    const call = view.laid.flow.arrows.find((arrow) => arrow.kind === "call");
    expect(call).toMatchObject({
      from: featureNodeId(web.projectId!, logIn.featureId),
      to: featureNodeId(api.projectId!, session.featureId),
    });
    if (call?.kind !== "call") throw new Error("no call");
    expect(call.call.evidence.map(({ call: request, route }) => [request.file, route.file])).toEqual([
      ["src/login.ts", "src/app/api/session/route.ts"],
    ]);
    expect(view.laid.layout.arrows[call.id]!.points.length).toBeGreaterThanOrEqual(2);
    expect(view.callGaps).toEqual([]);
  });

  it("selects the Feature the place names, with the map around it", async () => {
    const { web, logIn, members } = await shop();
    const view = await readWorkspaceMap(members, { member: web.projectId, feature: logIn.featureId });

    expect(view.selection?.feature.name).toBe("Log in");
    expect(view.selection?.goesTo.map((end) => end.kind === "feature" && end.feature.memberName)).toEqual(["api"]);
    expect(view.laid.flow.frames).toHaveLength(3);
  });
});
