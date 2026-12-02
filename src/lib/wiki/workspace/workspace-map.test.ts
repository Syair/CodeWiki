import { describe, expect, it } from "vitest";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import { pathThroughBox } from "@/lib/wiki/feature-map/overview";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import {
  featureNodeId,
  workspaceMapModel,
  workspaceMapStop,
  workspaceOverview,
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

  it("puts the first of two checkouts of one project on the map, and says so of the second", () => {
    const { members } = shop();
    const twin: MapMember = { ...members[1]!, identity: "/work/api-copy", name: "api copy" };
    const model = workspaceMapModel([...members, twin]);

    expect(model.drawn.map((member) => member.name)).toEqual(["web", "api"]);
    expect(model.members.at(-1)!.note).toBe("api has the same Project id, and is on the map in its place.");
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
