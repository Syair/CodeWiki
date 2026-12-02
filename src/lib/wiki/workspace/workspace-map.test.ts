import { describe, expect, it } from "vitest";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import { NO_DOMAIN } from "@/lib/wiki/feature-map/layers";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import {
  domainNodeId,
  featureNodeId,
  workspaceDomainLevel,
  workspaceLevel,
  workspaceMapModel,
  workspaceMapStop,
  workspaceSelection,
  type MapMember,
} from "./workspace-map";

const projectId = () => newFeatureId() as string as ProjectId;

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
  return { W, A, OUTSIDE, account, catalogue, auth, issue, refresh, health, browse, signUp, logIn, elsewhere, members };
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

  it("puts the first of two checkouts of one project on the map, and says so of the second", () => {
    const { members } = shop();
    const twin: MapMember = { ...members[1]!, identity: "/work/api-copy", name: "api copy" };
    const model = workspaceMapModel([...members, twin]);

    expect(model.drawn.map((member) => member.name)).toEqual(["web", "api"]);
    expect(model.members.at(-1)!.note).toBe("api has the same Project id, and is on the map in its place.");
  });
});

describe("workspaceLevel", () => {
  it("frames each member's top-level Feature domains, with an arrow per pair of boxes a hand-over joins", () => {
    const { members, W, A, account, catalogue, auth } = shop();
    const level = workspaceLevel(workspaceMapModel(members));

    expect(level.frames.map((frame) => [frame.name, frame.domains.map((domain) => domain.name), frame.note])).toEqual([
      ["web", ["Account", "Catalogue"], null],
      ["api", ["Auth", expect.any(String)], null],
      ["worker", [], "Its wiki has no Project id."],
    ]);
    expect(level.frames[1]!.domains.map((domain) => [domain.key, domain.features, domain.handOversInside])).toEqual([
      [auth, 2, 1],
      [NO_DOMAIN, 1, 0],
    ]);
    expect(level.arrows.map(({ from, to, acrossMembers, handOvers }) => [from, to, acrossMembers, handOvers.length])).toEqual([
      [domainNodeId(W, account), domainNodeId(W, catalogue), false, 1],
      [domainNodeId(W, account), domainNodeId(A, auth), true, 1],
    ]);
  });
});

describe("workspaceDomainLevel", () => {
  it("opens one member's Feature domain, with the Feature domains it hands over to at the edge, in any member", () => {
    const { members, W, A, account, catalogue, auth, logIn, signUp } = shop();
    const level = workspaceDomainLevel(workspaceMapModel(members), W, account)!;

    expect(level.features.map((box) => box.name)).toEqual([logIn.name]);
    expect(level.alone.map((box) => box.name)).toEqual([signUp.name]);
    expect(level.others.map(({ id, name, memberName, otherMember }) => [id, name, memberName, otherMember])).toEqual([
      [domainNodeId(W, catalogue), "Catalogue", "web", false],
      [domainNodeId(A, auth), "Auth", "api", true],
    ]);
    expect(level.arrows.map(({ from, to, crosses, acrossMembers }) => [from, to, crosses, acrossMembers])).toEqual([
      [featureNodeId(W, logIn.featureId), domainNodeId(W, catalogue), true, false],
      [featureNodeId(W, logIn.featureId), domainNodeId(A, auth), true, true],
    ]);
  });

  it("draws a hand-over that arrives from another member at the edge it comes from", () => {
    const { members, W, A, account, auth, issue, refresh } = shop();
    const level = workspaceDomainLevel(workspaceMapModel(members), A, auth)!;

    expect(level.features.map((box) => box.name)).toEqual([issue.name, refresh.name]);
    expect(level.arrows.map(({ from, to, crosses }) => [from, to, crosses])).toEqual([
      [domainNodeId(W, account), featureNodeId(A, issue.featureId), true],
      [featureNodeId(A, issue.featureId), featureNodeId(A, refresh.featureId), false],
    ]);
  });

  it("holds no level for a Feature domain or a member the map does not hold", () => {
    const { members, W, A, auth } = shop();
    const model = workspaceMapModel(members);
    expect(workspaceDomainLevel(model, W, auth)).toBeNull();
    expect(workspaceDomainLevel(model, projectId(), auth)).toBeNull();
    expect(workspaceDomainLevel(model, A, NO_DOMAIN)!.alone.map((box) => box.name)).toEqual(["Report health"]);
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
  it("opens a Feature in its top-level Feature domain, whatever domain the URL names", () => {
    const { members, A, auth, issue } = shop();
    const stop = workspaceMapStop(workspaceMapModel(members), { member: A, domain: null, feature: issue.featureId });
    expect(stop.level === "domain" && [stop.domain.key, stop.selection?.feature.name]).toEqual([auth, issue.name]);
  });

  it("opens the first level, saying what it could not find, for a place the map does not hold", () => {
    const { members, W, auth } = shop();
    const model = workspaceMapModel(members);
    expect(workspaceMapStop(model, { member: null, domain: null, feature: null })).toEqual({ level: "workspace", missing: null });
    expect(workspaceMapStop(model, { member: projectId(), domain: null, feature: null })).toEqual({
      level: "workspace",
      missing: "That project is not a member of this Workspace.",
    });
    expect(workspaceMapStop(model, { member: W, domain: auth, feature: null })).toEqual({
      level: "workspace",
      missing: "web's Feature map has no such top-level Feature domain now.",
    });
    expect(workspaceMapStop(model, { member: W, domain: null, feature: newFeatureId() })).toEqual({
      level: "workspace",
      missing: "web's Feature map does not hold that Feature now.",
    });
  });
});
