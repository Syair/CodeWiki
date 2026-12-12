import { describe, expect, it } from "vitest";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import { pathThroughBox } from "@/lib/wiki/feature-map/overview";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import type { ApiCallEvidence } from "./api-calls";
import type { Connection, ConnectionId, External } from "./workspace-map-file";
import {
  externalNodeId,
  featureNodeId,
  isDrawn,
  workspacePath,
  workspaceMapModel,
  workspaceMapStop,
  workspaceOverview,
  workspaceSelection,
  type MapMember,
} from "./workspace-map";

const projectId = () => newFeatureId() as string as ProjectId;

/** A request in `file` of the calling member that the route in `routeFile` serves. */
function request(file: string, routeFile: string, path: string, certainty: ApiCallEvidence["certainty"] = "certain"): ApiCallEvidence {
  const segments = path.split("/").filter(Boolean).map((text) => ({ kind: "literal" as const, text }));
  return {
    call: { path, segments, method: "GET", absolute: false, file, line: 3, text: `fetch("${path}")` },
    route: { path, segments, method: "GET", framework: "next-app", file: routeFile, line: 1 },
    certainty,
  };
}

/**
 * `web` and `api` are on the map; `worker` has no Project id. In `web`,
 * "Log in" hands over to "Browse" in another of its Feature domains, to
 * `api`'s "Issue a session", and to a project outside the Workspace. In
 * `api`, "Issue a session" hands over to "Refresh a token" beside it.
 */
function shop() {
  const [W, A, OUTSIDE] = [projectId(), projectId(), projectId()];
  const [account, catalogue, auth] = [newFeatureDomainId(), newFeatureDomainId(), newFeatureDomainId()];
  const issue = testFeature("Issue a session", { domainId: auth });
  const refresh = testFeature("Refresh a token", { domainId: auth });
  const health = testFeature("Report health");
  issue.handsOverTo = [{ featureId: refresh.featureId }];
  const browse = testFeature("Browse", { domainId: catalogue });
  const signUp = testFeature("Sign up", { domainId: account });
  const logIn = testFeature("Log in", { domainId: account });
  const elsewhere = newFeatureId();
  logIn.handsOverTo = [
    { featureId: browse.featureId },
    { projectId: A, featureId: issue.featureId, unverified: true },
    { projectId: OUTSIDE, featureId: elsewhere },
  ];
  const members: MapMember[] = [
    {
      identity: "/work/web",
      name: "web",
      projectId: W,
      note: null,
      map: testMap(
        [logIn, signUp, browse],
        [
          { domainId: account, name: "Account", parentDomainId: null },
          { domainId: catalogue, name: "Catalogue", parentDomainId: null },
        ],
      ),
    },
    {
      identity: "/work/api",
      name: "api",
      projectId: A,
      note: null,
      map: testMap([issue, refresh, health], [{ domainId: auth, name: "Auth", parentDomainId: null }]),
    },
    { identity: "/work/worker", name: "worker", projectId: null, map: null, note: "Its wiki has no Project id." },
  ];
  return { W, A, OUTSIDE, issue, refresh, health, browse, signUp, logIn, elsewhere, members };
}

describe("workspaceMapModel", () => {
  it("reads every hand-over of every member, and names the one whose target is not on the map", () => {
    const { members, logIn, browse, issue, refresh, OUTSIDE, elsewhere } = shop();
    const model = workspaceMapModel(members);

    expect(model.drawn.map((member) => member.name)).toEqual(["web", "api"]);
    expect(model.handOvers.map(({ from, to, unverified }) => [from.name, to.name, to.memberName, unverified])).toEqual([
      [logIn.name, browse.name, "web", false],
      [logIn.name, issue.name, "api", true],
      [issue.name, refresh.name, "api", false],
    ]);
    expect(model.gaps).toEqual([
      expect.objectContaining({ projectId: OUTSIDE, featureId: elsewhere, reason: "Its project is not a member of this Workspace." }),
    ]);
  });

  it("draws the bound checkout and explains why the other copy is absent", () => {
    const { members } = shop();
    const twin: MapMember = { ...members[1]!, identity: "/work/api-copy", name: "api copy" };
    members[1]!.checkout = "api-checkout";
    const model = workspaceMapModel([...members, twin]);

    expect(model.drawn.map((member) => member.name)).toEqual(["web", "api"]);
    expect(model.members.at(-1)!.note).toBe("api serves the same Project id. Its checkout is used on this map.");
    // A selected Feature names the very checkout it was read from, not just the id the twins share (COD-303).
    const feature = members[1]!.map!.features[0]!;
    expect(workspaceSelection(model, members[1]!.projectId!, feature.featureId)!.memberIdentity).toBe(members[1]!.identity);
  });
});

describe("workspaceOverview", () => {
  it("frames each member's Features a hand-over joins, and counts the rest apart, every Feature somewhere", () => {
    const { members, logIn, signUp, browse, issue, refresh, health } = shop();
    const { frames } = workspaceOverview(workspaceMapModel(members));

    expect(frames.map((frame) => [frame.name, frame.features.map((box) => box.name), frame.alone.map((box) => box.name), frame.note])).toEqual([
      ["web", [logIn.name, browse.name], [signUp.name], null],
      ["api", [issue.name, refresh.name], [health.name], null],
      ["worker", [], [], "Its wiki has no Project id."],
    ]);
    // A box names its top-level Feature domain, and none for a Feature in none.
    expect(frames[0]!.features.map((box) => box.domainName)).toEqual(["Account", "Catalogue"]);
    expect(frames[1]!.alone[0]!.domainName).toBeNull();
  });

  it("draws every hand-over from one Feature's box to the other's, marking the ones across members", () => {
    const { members, W, A, logIn, browse, issue, refresh } = shop();
    const { arrows } = workspaceOverview(workspaceMapModel(members));

    expect(arrows.map(({ from, to, acrossMembers }) => [from, to, acrossMembers])).toEqual([
      [featureNodeId(W, logIn.featureId), featureNodeId(W, browse.featureId), false],
      [featureNodeId(W, logIn.featureId), featureNodeId(A, issue.featureId), true],
      [featureNodeId(A, issue.featureId), featureNodeId(A, refresh.featureId), false],
    ]);
  });

  it("lights the whole path through a Feature across members, and leaves a side branch out", () => {
    const { members, W, A, logIn, browse, issue, refresh } = shop();
    const { arrows } = workspaceOverview(workspaceMapModel(members));

    const path = pathThroughBox(arrows, featureNodeId(A, issue.featureId));
    expect([...path.boxes].sort()).toEqual(
      [featureNodeId(W, logIn.featureId), featureNodeId(A, issue.featureId), featureNodeId(A, refresh.featureId)].sort(),
    );
    expect(path.boxes.has(featureNodeId(W, browse.featureId))).toBe(false);
  });
});

describe("workspaceSelection", () => {
  it("says where a Feature's user goes on to and comes from across members, a target off the map as a gap", () => {
    const { members, W, A, issue, logIn, refresh, browse, elsewhere } = shop();
    const model = workspaceMapModel(members);

    const fromApi = workspaceSelection(model, A, issue.featureId)!;
    expect(fromApi.goesTo).toEqual([{ kind: "feature", feature: expect.objectContaining({ name: refresh.name }), unverified: false }]);
    expect(fromApi.reachedFrom.map((source) => [source.name, source.memberName])).toEqual([[logIn.name, "web"]]);

    const fromWeb = workspaceSelection(model, W, logIn.featureId)!;
    expect(fromWeb.goesTo.map((end) => (end.kind === "feature" ? end.feature.name : end.featureId))).toEqual([
      browse.name,
      issue.name,
      elsewhere,
    ]);
  });
});

describe("workspaceMapStop", () => {
  it("selects the Feature a place names", () => {
    const { members, A, issue } = shop();
    expect(workspaceMapStop(workspaceMapModel(members), { member: A, feature: issue.featureId }).selection?.feature.name).toBe(
      issue.name,
    );
  });

  it("selects nothing, saying what it could not find, for a place the map does not hold", () => {
    const { members, W } = shop();
    const model = workspaceMapModel(members);
    expect(workspaceMapStop(model, { member: null, feature: null })).toEqual({ selection: null, missing: null });
    expect(workspaceMapStop(model, { member: projectId(), feature: newFeatureId() })).toEqual({
      selection: null,
      missing: "That project is not a member of this Workspace.",
    });
    expect(workspaceMapStop(model, { member: W, feature: newFeatureId() })).toEqual({
      selection: null,
      missing: "web's Feature map does not hold that Feature now.",
    });
  });
});

describe("API calls on the map", () => {
  /**
   * `checkout` (in `web`) cites `src/cart.ts`, which requests `/api/orders`;
   * `orders` (in `api`) cites the route file that serves it. `src/stray.ts`
   * requests `/api/orders` too, and no Feature of `web` cites it.
   */
  function calling() {
    const [W, A] = [projectId(), projectId()];
    const checkout = testFeature("Check out", { files: ["src/cart.ts"] });
    const browse = testFeature("Browse");
    const orders = testFeature("Create an order", { files: ["src/app/api/orders/route.ts"] });
    const members: MapMember[] = [
      { identity: "/web", name: "web", projectId: W, note: null, map: testMap([checkout, browse]) },
      { identity: "/api", name: "api", projectId: A, note: null, map: testMap([orders]) },
    ];
    const evidence = [
      request("src/cart.ts", "src/app/api/orders/route.ts", "/api/orders"),
      request("src/cart.ts", "src/app/api/orders/route.ts", "/api/orders", "guess"),
      request("src/stray.ts", "src/app/api/orders/route.ts", "/api/orders"),
    ];
    return { W, A, checkout, browse, orders, members, calls: [{ from: "/web", to: "/api", evidence }] };
  }

  it("puts each request on the Feature citing its file and the Feature citing its route's, one line per pair", () => {
    const { W, A, checkout, orders, members, calls } = calling();
    const model = workspaceMapModel(members, calls);

    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]).toMatchObject({
      from: { name: checkout.name, memberName: "web" },
      to: { name: orders.name, memberName: "api" },
      certainty: "certain",
    });
    expect(model.calls[0]!.evidence).toHaveLength(2);
    const [arrow] = workspaceOverview(model).arrows;
    expect(arrow).toMatchObject({
      kind: "call",
      from: featureNodeId(W, checkout.featureId),
      to: featureNodeId(A, orders.featureId),
      acrossMembers: true,
    });
  });

  it("names a request no Feature cites as a gap, and never guesses a Feature for it", () => {
    const { members, calls } = calling();
    expect(workspaceMapModel(members, calls).callGaps).toEqual([
      expect.objectContaining({ fromMember: "web", toMember: "api", reason: "No Feature of web cites src/stray.ts in its Map evidence." }),
    ]);
  });

  it("draws a Feature a call joins as a box, and lists its calls when it is selected", () => {
    const { A, browse, orders, members, calls } = calling();
    const model = workspaceMapModel(members, calls);
    const [web, api] = workspaceOverview(model).frames;
    expect(web!.features.map((box) => box.name)).toEqual(["Check out"]);
    expect(web!.alone.map((box) => box.name)).toEqual([browse.name]);
    expect(api!.features.map((box) => box.name)).toEqual([orders.name]);

    const selected = workspaceSelection(model, A, orders.featureId)!;
    expect(selected.calledBy.map((call) => call.from.name)).toEqual(["Check out"]);
    expect(selected.calls).toEqual([]);
  });
});

describe("Connections on the Workspace map", () => {
  const QUEUE: External = { key: "sqs:orders", kind: "queue", name: "Orders queue", note: "" };
  const cid = () => newFeatureId() as string as ConnectionId;

  /**
   * `web`'s "Log in" publishes to the Orders queue, which `api`'s "Report
   * health" consumes from; "Sign up" calls a Feature `api` does not hold,
   * and the queue triggers a Feature of `worker`, which is not on the map.
   */
  function connected() {
    const built = shop();
    const { W, A, logIn, health, signUp } = built;
    const connections: Connection[] = [
      {
        connectionId: cid(),
        from: { kind: "feature", projectId: W, featureId: logIn.featureId },
        to: { kind: "external", key: QUEUE.key },
        verb: "publishes-to",
        note: "",
        evidence: [],
      },
      {
        connectionId: cid(),
        from: { kind: "feature", projectId: A, featureId: health.featureId },
        to: { kind: "external", key: QUEUE.key },
        verb: "consumes-from",
        note: "",
        evidence: [],
      },
      {
        connectionId: cid(),
        from: { kind: "feature", projectId: W, featureId: signUp.featureId },
        to: { kind: "feature", projectId: A, featureId: newFeatureId() },
        verb: "calls",
        note: "",
        evidence: [],
      },
      {
        connectionId: cid(),
        from: { kind: "external", key: QUEUE.key },
        to: { kind: "feature", projectId: newFeatureId() as string as ProjectId, featureId: newFeatureId() },
        verb: "triggers",
        note: "",
        evidence: [],
      },
    ];
    const model = workspaceMapModel(built.members, [], { externals: [QUEUE], connections });
    return { ...built, model, connections };
  }

  it("finds each end on the map, and names a Feature or a member it does not hold as a gap", () => {
    const { model, logIn } = connected();
    const [published, consumed, missing, stranger] = model.connections;
    expect(published!.from).toEqual({ kind: "feature", feature: expect.objectContaining({ name: logIn.name, memberName: "web" }) });
    expect(published!.to).toEqual({ kind: "external", key: QUEUE.key, name: "Orders queue", externalKind: "queue" });
    expect(isDrawn(consumed!)).toBe(true);
    expect(missing!.to).toMatchObject({ kind: "gap", reason: "api's Feature map does not hold it now." });
    expect(stranger!.to).toMatchObject({ kind: "gap", reason: expect.stringContaining("may not be registered here") });
    expect(model.connections.filter(isDrawn)).toHaveLength(2);
  });

  it("draws only the Connections it can, and puts each Feature they reach in its frame", () => {
    const { model, W, A, logIn, health, signUp } = connected();
    const overview = workspaceOverview(model);
    expect(overview.externals.map((box) => box.id)).toEqual([externalNodeId(QUEUE.key)]);
    expect(overview.arrows.filter((arrow) => arrow.kind === "connection").map((arrow) => [arrow.from, arrow.to])).toEqual([
      [featureNodeId(W, logIn.featureId), externalNodeId(QUEUE.key)],
      [featureNodeId(A, health.featureId), externalNodeId(QUEUE.key)],
    ]);
    const api = overview.frames.find((frame) => frame.name === "api")!;
    expect(api.features.map((box) => box.name)).toContain("Report health");
    // A Connection with a gap at one end joins nothing on the map.
    const web = overview.frames.find((frame) => frame.name === "web")!;
    expect(web.alone.map((box) => box.featureId)).toContain(signUp.featureId);
  });

  it("lights one path from a Feature that publishes to a queue to the Feature that consumes from it", () => {
    const { model, W, A, logIn, health } = connected();
    const overview = workspaceOverview(model);
    const path = workspacePath(overview.arrows, featureNodeId(W, logIn.featureId));
    expect(path.boxes.has(externalNodeId(QUEUE.key))).toBe(true);
    expect(path.boxes.has(featureNodeId(A, health.featureId))).toBe(true);
    // From the queue, both ways.
    const fromQueue = workspacePath(overview.arrows, externalNodeId(QUEUE.key));
    expect(fromQueue.boxes.has(featureNodeId(W, logIn.featureId))).toBe(true);
    expect(fromQueue.boxes.has(featureNodeId(A, health.featureId))).toBe(true);
  });

  it("lists a selected Feature's Connections both ways, and a selected External's", () => {
    const { model, W, A, logIn, health } = connected();
    const feature = workspaceSelection(model, W, logIn.featureId)!;
    expect(feature.connectionsOut.map(({ connection }) => connection.verb)).toEqual(["publishes-to"]);
    expect(feature.connectionsIn).toEqual([]);
    expect(workspaceSelection(model, A, health.featureId)!.connectionsOut.map(({ connection }) => connection.verb)).toEqual([
      "consumes-from",
    ]);

    const stop = workspaceMapStop(model, { member: null, feature: null, external: QUEUE.key });
    expect(stop.selection).toBeNull();
    expect(stop.externalSelection!.external).toEqual(QUEUE);
    expect(stop.externalSelection!.connectionsIn.map(({ connection }) => connection.verb)).toEqual(["publishes-to", "consumes-from"]);
    expect(stop.externalSelection!.connectionsOut.map(({ connection }) => connection.verb)).toEqual(["triggers"]);
    expect(workspaceMapStop(model, { member: null, feature: null, external: "stripe" })).toMatchObject({
      externalSelection: null,
      missing: "This Workspace has no External with that key now.",
    });
  });

  it("selects a Connection by its id, lighting its arrow and its two ends, and one it cannot draw lighting nothing (COD-303)", () => {
    const { model, connections, W, logIn } = connected();
    const [published, , dangling] = connections;
    const stop = workspaceMapStop(model, { member: null, feature: null, connection: published!.connectionId });
    expect(stop.selection).toBeNull();
    expect(stop.connectionSelection!.connection.connection).toEqual(published);
    expect([...stop.connectionSelection!.lit.arrows]).toEqual([`connection:${published!.connectionId}`]);
    expect([...stop.connectionSelection!.lit.boxes]).toEqual([featureNodeId(W, logIn.featureId), externalNodeId(QUEUE.key)]);

    const gap = workspaceMapStop(model, { member: null, feature: null, connection: dangling!.connectionId });
    expect(gap.connectionSelection!.connection.to.kind).toBe("gap");
    expect(gap.connectionSelection!.lit.arrows.size + gap.connectionSelection!.lit.boxes.size).toBe(0);

    expect(workspaceMapStop(model, { member: null, feature: null, connection: cid() })).toMatchObject({
      connectionSelection: null,
      missing: "This Workspace has no Connection with that id now.",
    });
  });
});
