import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureMapEvidence } from "@/lib/drift/map-evidence";
import { addProject, getProjectByPath } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { readWorkspaceMap } from "./workspace-map-read";
import * as apiCalls from "./api-calls";
import { aloneNodeId, externalNodeId, featureNodeId, frameNodeId, noteNodeId } from "./workspace-map";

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
    const view = await readWorkspaceMap(members, { member: null, feature: null }, null);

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

  it("skips a cross-member source scan when only one checkout is registered", async () => {
    const { web, logIn } = await shop();
    const read = vi.spyOn(apiCalls, "readApiCalls");
    try {
      const view = await readWorkspaceMap([web.member], { member: web.projectId, feature: logIn.featureId }, null);
      expect(read).not.toHaveBeenCalled();
      expect(view.selection).not.toBeNull();
      expect(view.laid.flow.arrows.some(arrow => arrow.kind === "call")).toBe(false);
    } finally {
      read.mockRestore();
    }
  });

  it("reports an incomplete HTTP scan even when it found no matching request", async () => {
    const { web, members } = await shop();
    const { SCAN_LIMITS } = await import("./http-routes");
    await writeFile(join(web.member.project!.path, "src/login.ts"), "x".repeat(SCAN_LIMITS.bytes + 1));
    const view = await readWorkspaceMap(members, { member: null, feature: null }, null);
    expect(view.truncatedMembers).toContain(web.member.project!.name);
    expect(view.callTotals.requests).toBe(0);
  });

  it("includes requests outside Feature evidence in the observed total without drawing them", async () => {
    const { web, members } = await shop();
    const root = web.member.project!.path;
    await copyFile(join(root, "src/login.ts"), join(root, "src/unmapped.ts"));
    const view = await readWorkspaceMap(members, { member: null, feature: null }, null);
    expect(view.callTotals).toMatchObject({ requests: 2, projectedRequests: 1, remainingRequests: 1 });
    expect(view.callGaps).toMatchObject([{ evidence: { call: { file: "src/unmapped.ts" } } }]);
  });

  it("redraws calls from the current checkout after a same-length uncommitted edit", async () => {
    const { web, members } = await shop();
    const read = async () => (await readWorkspaceMap(members, { member: null, feature: null }, null))
      .laid.flow.arrows.filter(arrow => arrow.kind === "call");
    const client = join(web.member.project!.path, "src/login.ts");
    const original = await readFile(client, "utf8");
    expect(await read()).toHaveLength(1);
    await writeFile(client, original.replace("/api/session", "/api/missing"));
    expect(await read()).toHaveLength(0);
    await writeFile(client, original);
    expect(await read()).toHaveLength(1);
  });

  it("draws the request one member's Feature makes of another's route as a call between the two Features", async () => {
    const { api, web, session, logIn, members } = await shop();
    const view = await readWorkspaceMap(members, { member: null, feature: null }, null);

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
    const view = await readWorkspaceMap(members, { member: web.projectId, feature: logIn.featureId }, null);

    expect(view.selection?.feature.name).toBe("Log in");
    expect(view.selection?.goesTo.map((end) => end.kind === "feature" && end.feature.memberName)).toEqual(["api"]);
    expect(view.laid.flow.frames).toHaveLength(3);
  });

  it("lays out each External of the save location as a box of its own, outside every member's frame", async () => {
    const { members } = await shop();
    const location = join(scratch, "saved");
    await mkdir(location, { recursive: true });
    await writeFile(
      join(location, "workspace-map.json"),
      JSON.stringify({
        schemaVersion: 1,
        externals: [{ key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Pulls orders hourly." }],
      }),
    );

    const view = await readWorkspaceMap(members, { member: null, feature: null }, location);

    expect(view.state).toMatchObject({ status: "ok", externals: [{ key: "n8n:order-sync" }] });
    expect(view.laid.flow.externals.map((box) => [box.id, box.name, box.kind])).toEqual([
      [externalNodeId("n8n:order-sync"), "Order sync", "workflow"],
    ]);
    const box = view.laid.layout.boxes[externalNodeId("n8n:order-sync")]!;
    expect(box).toBeDefined();
    const overlaps = (a: typeof box, b: typeof box) =>
      a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
    for (const frame of view.laid.flow.frames) {
      expect(overlaps(box, view.laid.layout.boxes[frameNodeId(frame.identity)]!)).toBe(false);
    }
  });

  it("reports a workspace-map.json it cannot use, and still draws the members", async () => {
    const { members } = await shop();
    const location = join(scratch, "saved");
    await mkdir(location, { recursive: true });
    await writeFile(join(location, "workspace-map.json"), '{ "schemaVersion": 1, "externals": [ trunc');

    const view = await readWorkspaceMap(members, { member: null, feature: null }, location);

    expect(view.state).toMatchObject({ status: "unavailable", path: join(location, "workspace-map.json") });
    expect(view.laid.flow.externals).toEqual([]);
    expect(view.laid.flow.frames).toHaveLength(3);
  });

  it("lays out each Connection as an arrow to or from an External, with its verb placed on its line", async () => {
    const { web, logIn, members } = await shop();
    const location = join(scratch, "saved");
    await mkdir(location, { recursive: true });
    await writeFile(
      join(location, "workspace-map.json"),
      JSON.stringify({
        schemaVersion: 2,
        externals: [{ key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "" }],
        connections: [
          {
            connectionId: "01M9EX00000000000000000C01",
            from: { kind: "feature", projectId: web.projectId, featureId: logIn.featureId },
            to: { kind: "external", key: "n8n:order-sync" },
            verb: "publishes-to",
            note: "On every order.",
            evidence: [],
          },
        ],
      }),
    );

    const view = await readWorkspaceMap(members, { member: null, feature: null, external: "n8n:order-sync" }, location);

    const arrow = view.laid.flow.arrows.find((each) => each.kind === "connection")!;
    expect(arrow).toMatchObject({ from: featureNodeId(web.projectId!, logIn.featureId), to: externalNodeId("n8n:order-sync") });
    expect(view.laid.labels[arrow.id]).toBe("publishes to");
    const label = view.laid.layout.arrows[arrow.id]!.label!;
    expect(label.width).toBeGreaterThan(0);
    expect(view.externalSelection!.connectionsIn).toHaveLength(1);
    expect(view.connections).toHaveLength(1);
  });

  it("checks each Connection's evidence in its member's checkout, and marks one whose cited code changed on its line and in the panel", async () => {
    const { web, logIn, members } = await shop();
    const location = join(scratch, "saved");
    await mkdir(location, { recursive: true });
    const reference = { kind: "file", path: "src/login.ts" } as const;
    const reading = { commit: "0123456789ab", head: `0123456789ab${"0".repeat(28)}`, cleanliness: null };
    const captured = await captureMapEvidence(dirname(web.wikiDir), reference, reading, new Date("2026-12-04T09:00:00.000Z"));
    if (!captured.ok) throw new Error(captured.refusal.message);
    await writeFile(
      join(location, "workspace-map.json"),
      JSON.stringify({
        schemaVersion: 2,
        externals: [{ key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "" }],
        connections: [
          {
            connectionId: "01M9EX00000000000000000C01",
            from: { kind: "feature", projectId: web.projectId, featureId: logIn.featureId },
            to: { kind: "external", key: "n8n:order-sync" },
            verb: "publishes-to",
            note: "",
            evidence: [{ projectId: web.projectId, reference, capture: captured.capture }],
          },
        ],
      }),
    );
    const place = { member: null, feature: null, external: "n8n:order-sync" } as const;

    const fresh = await readWorkspaceMap(members, place, location);
    expect(fresh.connections[0]!.verdict).toMatchObject({ state: "fresh", evidence: [{ status: "fresh" }] });

    await writeFile(join(dirname(web.wikiDir), "src", "login.ts"), 'export const logIn = () => fetch("/api/login");\n');
    const view = await readWorkspaceMap(members, place, location);
    const arrow = view.laid.flow.arrows.find((each) => each.kind === "connection")!;
    expect(view.laid.labels[arrow.id]).toBe("publishes to · changed");
    expect(view.externalSelection!.connectionsIn[0]!.verdict).toMatchObject({
      state: "stale",
      evidence: [{ projectId: web.projectId, reference, status: "stale" }],
    });
  });

  describe("API calls an approved calls Connection cites (COD-296)", () => {
    const LOGIN = [
      'export const logIn = () => fetch("/api/session", { method: "POST" });',
      'export const logOut = () => fetch("/api/session", { method: "DELETE" });',
      "",
    ].join("\n");
    const ROUTE = "export async function POST() {}\nexport async function DELETE() {}\n";
    const reading = { commit: "0123456789ab", head: `0123456789ab${"0".repeat(28)}`, cleanliness: null };

    /** `web`'s "Log in" logs in and out against `api`'s "Issue a session"; one Connection, citing `cited`, joins them. */
    async function folded(cited: { member: "web" | "api"; reference: ReferenceAnchor }[], extra: Record<string, unknown> = {}) {
      const api = await checkout("api", true, { "src/app/api/session/route.ts": ROUTE });
      const web = await checkout("web", true, { "src/login.ts": LOGIN });
      const session = testFeature("Issue a session", { files: ["src/app/api/session/route.ts"] });
      const logIn = testFeature("Log in", { files: ["src/login.ts"] });
      logIn.handsOverTo = [{ projectId: api.projectId!, featureId: session.featureId }];
      await writeMap(api.wikiDir, testMap([session]));
      await writeMap(web.wikiDir, testMap([logIn]));
      const evidence = [];
      for (const { member, reference } of cited) {
        const at = member === "web" ? web : api;
        const captured = await captureMapEvidence(dirname(at.wikiDir), reference, reading, new Date("2026-12-04T09:00:00.000Z"));
        if (!captured.ok) throw new Error(captured.refusal.message);
        evidence.push({ projectId: at.projectId, reference, capture: captured.capture });
      }
      const location = join(scratch, "saved");
      await mkdir(location, { recursive: true });
      await writeFile(
        join(location, "workspace-map.json"),
        JSON.stringify({
          schemaVersion: 4,
          externals: [],
          connections: [
            {
              connectionId: "01M9EX00000000000000000C01",
              from: { kind: "feature", projectId: web.projectId, featureId: logIn.featureId },
              to: { kind: "feature", projectId: api.projectId, featureId: session.featureId },
              verb: "calls",
              note: "",
              evidence,
              ...extra,
            },
          ],
          handOvers: [],
        }),
      );
      return { api, web, session, logIn, location, members: [web.member, api.member] };
    }

    const logInSite = { member: "web", reference: { kind: "symbol", path: "src/login.ts", symbol: "logIn" } } as const;
    const postSite = { member: "api", reference: { kind: "symbol", path: "src/app/api/session/route.ts", symbol: "POST" } } as const;
    const methods = (evidence: readonly { call: { method: string | null } }[]) => evidence.map(({ call }) => call.method);

    it("draws the request the Connection cites as the Connection, the other as the call's arrow, and writes nothing", async () => {
      const { api, web, location, members } = await folded([logInSite, postSite]);
      const files = [join(location, "workspace-map.json"), featureMapPath(web.wikiDir), featureMapPath(api.wikiDir)];
      const before = await Promise.all(files.map((file) => readFile(file)));

      const view = await readWorkspaceMap(members, { member: null, feature: null }, location);

      expect(view.connections[0]!.verdict?.state).toBe("fresh");
      expect(view.folds.map((fold) => methods(fold.covered.evidence))).toEqual([["POST"]]);
      const call = view.laid.flow.arrows.find((arrow) => arrow.kind === "call");
      expect(call?.kind === "call" && methods(call.call.evidence)).toEqual(["DELETE"]);
      const connection = view.laid.flow.arrows.find((arrow) => arrow.kind === "connection")!;
      expect(view.laid.labels[connection.id]).toBe("calls · 1 request");
      // The raw map draws the call whole, beside the Connection with its verb alone.
      const raw = view.rawLaid!.flow.arrows;
      const whole = raw.find((arrow) => arrow.kind === "call");
      expect(whole?.kind === "call" && methods(whole.call.evidence)).toEqual(["POST", "DELETE"]);
      expect(view.rawLaid!.labels[connection.id]).toBe("calls");
      expect(view.rawLaid!.layout.arrows[whole!.id]).toBeDefined();
      // The Hand-over between the same two Features stays its own arrow in both.
      expect(view.laid.flow.arrows.filter((arrow) => arrow.kind === "hand-over")).toHaveLength(1);
      expect(raw.filter((arrow) => arrow.kind === "hand-over")).toHaveLength(1);

      expect(await Promise.all(files.map((file) => readFile(file)))).toEqual(before);
      const again = await readWorkspaceMap(members, { member: null, feature: null }, location);
      expect(again.folds.map((fold) => methods(fold.covered.evidence))).toEqual([["POST"]]);
    });

    it("folds every request the Connection cites, leaving no call arrow", async () => {
      const { members, location } = await folded([
        logInSite,
        postSite,
        { member: "web", reference: { kind: "symbol", path: "src/login.ts", symbol: "logOut" } },
        { member: "api", reference: { kind: "symbol", path: "src/app/api/session/route.ts", symbol: "DELETE" } },
      ]);
      const view = await readWorkspaceMap(members, { member: null, feature: null }, location);
      expect(view.laid.flow.arrows.filter((arrow) => arrow.kind === "call")).toEqual([]);
      expect(view.folds.map((fold) => methods(fold.covered.evidence))).toEqual([["POST", "DELETE"]]);
    });

    it("does not fold on equal ends when the Connection cites the files whole, and lays out no raw map", async () => {
      const { members, location } = await folded([
        { member: "web", reference: { kind: "file", path: "src/login.ts" } },
        { member: "api", reference: { kind: "file", path: "src/app/api/session/route.ts" } },
      ]);
      const view = await readWorkspaceMap(members, { member: null, feature: null }, location);
      expect(view.connections[0]!.verdict?.state).toBe("fresh");
      expect(view.folds).toEqual([]);
      expect(view.rawLaid).toBeNull();
      const call = view.laid.flow.arrows.find((arrow) => arrow.kind === "call");
      expect(call?.kind === "call" && methods(call.call.evidence)).toEqual(["POST", "DELETE"]);
    });

    it("does not fold into an unverified Connection", async () => {
      const { members, location } = await folded([logInSite, postSite], { unverified: true });
      expect((await readWorkspaceMap(members, { member: null, feature: null }, location)).folds).toEqual([]);
    });

    it("does not fold once the cited code changed", async () => {
      const { web, members, location } = await folded([logInSite, postSite]);
      await writeFile(join(dirname(web.wikiDir), "src", "login.ts"), LOGIN.replace("logIn = () =>", "logIn = async () =>"));
      const view = await readWorkspaceMap(members, { member: null, feature: null }, location);
      expect(view.connections[0]!.verdict?.state).toBe("stale");
      expect(view.folds).toEqual([]);
    });

    // Review of PR #208, finding 1: a verdict judged in one checkout never vouches for another's request.
    it("does not fold when two members hold the Project id, whichever comes first", async () => {
      const { web, api, location } = await folded([logInSite, postSite]);
      // A second checkout of `web` with no Feature map, whose cited code still matches the capture.
      const copy = await checkout("web-copy", true, { "src/login.ts": LOGIN });
      await copyFile(join(web.wikiDir, "policy.json"), join(copy.wikiDir, "policy.json"));
      // The checkout on the map changed its request inside the cited function.
      await writeFile(join(dirname(web.wikiDir), "src", "login.ts"), LOGIN.replace('"/api/session", { method: "POST" }', '"/api/session", { method: "POST", body: "x" }'));

      const first = await readWorkspaceMap([copy.member, web.member, api.member], { member: null, feature: null }, location);
      // Without a binding, the unchanged copy cannot make the citation Fresh.
      expect(first.connections[0]!.verdict?.state).toBe("unknown");
      expect(first.connections[0]!.verdict?.evidence[0]?.status).toBe("gap");
      // Each checkout makes its own POST and DELETE, even with the same Project id.
      expect(first.callTotals).toMatchObject({ requests: 4, projectedRequests: 0 });
      expect(first.callGaps.map(gap => gap.evidence.call.method).sort()).toEqual(["DELETE", "DELETE", "POST", "POST"]);
      expect(first.callGaps.every(gap => gap.reason.includes("Several members share"))).toBe(true);
      expect(first.folds).toEqual([]);
      const second = await readWorkspaceMap([web.member, copy.member, api.member], { member: null, feature: null }, location);
      expect(second.callTotals).toEqual(first.callTotals);
      expect(second.connections[0]!.verdict).toEqual(first.connections[0]!.verdict);
      expect(second.folds).toEqual([]);
    });
  });
});
