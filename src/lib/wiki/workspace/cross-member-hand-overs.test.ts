import { describe, expect, it } from "vitest";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import { distinctHandOvers, handOverProblems, handOversInMemberMap, nameEnd, withStoredHandOvers } from "./cross-member-hand-overs";
import type { MapMember } from "./workspace-map";

const [WEB, API, PAY] = [newFeatureId(), newFeatureId(), newFeatureId()] as unknown as ProjectId[];

function shop() {
  const logIn = testFeature("Log in");
  const browse = testFeature("Browse");
  const session = testFeature("Issue a session");
  const web = testMap([logIn, browse]);
  const api = { ...testMap([session]), retiredFeatures: [{ featureId: newFeatureId(), name: "Old token", successors: [session.featureId] }] };
  const members: MapMember[] = [
    { identity: "/work/web", name: "web", projectId: WEB, map: web, note: null },
    { identity: "/work/api", name: "api", projectId: API, map: api, note: null },
  ];
  const toSession = { from: { projectId: WEB, featureId: logIn.featureId }, to: { projectId: API, featureId: session.featureId } };
  return { logIn, browse, session, web, api, members, toSession };
}

describe("withStoredHandOvers", () => {
  it("puts each Hand-over the Workspace stores on the Feature it leaves from, after the map's own, and changes nothing else", () => {
    const { web, logIn, browse, toSession } = shop();
    const local = { ...logIn, handsOverTo: [{ featureId: browse.featureId }] };
    const map = { ...web, features: [local, browse] };

    const read = withStoredHandOvers(map, WEB, [{ ...toSession, unverified: true }]);

    expect(read.features[0]!.handsOverTo).toEqual([
      { featureId: browse.featureId },
      { projectId: API, featureId: toSession.to.featureId, unverified: true },
    ]);
    expect(read.features[1]).toBe(browse);
    expect(map.features[0]!.handsOverTo).toHaveLength(1);
  });

  it("reads one both the map and the Workspace hold once, as the Workspace stores it, where the map had it", () => {
    const { web, logIn, browse, toSession } = shop();
    const held = { ...logIn, handsOverTo: [{ projectId: API, featureId: toSession.to.featureId, unverified: true as const }, { featureId: browse.featureId }] };

    const read = withStoredHandOvers({ ...web, features: [held, browse] }, WEB, [toSession]);

    expect(read.features[0]!.handsOverTo).toEqual([{ projectId: API, featureId: toSession.to.featureId }, { featureId: browse.featureId }]);
  });

  it("leaves a map alone for another member's Hand-overs, one from a Feature it does not hold, and a member with no Project id", () => {
    const { web, toSession } = shop();
    const fromElsewhere = { from: { projectId: PAY, featureId: newFeatureId() }, to: toSession.to };
    const fromNowhere = { from: { projectId: WEB, featureId: newFeatureId() }, to: toSession.to };

    expect(withStoredHandOvers(web, WEB, [fromElsewhere, fromNowhere])).toEqual(web);
    expect(withStoredHandOvers(web, null, [toSession])).toBe(web);
  });
});

describe("the other helpers", () => {
  it("lists what a member's map still holds as the Workspace would store it, and counts each Hand-over once", () => {
    const { web, logIn, browse, toSession } = shop();
    const held = { ...logIn, handsOverTo: [{ featureId: browse.featureId }, { projectId: API, featureId: toSession.to.featureId, unverified: true as const }] };

    expect(handOversInMemberMap({ ...web, features: [held, browse] }, WEB)).toEqual([{ ...toSession, unverified: true }]);
    expect(distinctHandOvers([toSession, { ...toSession, unverified: true }])).toEqual([toSession]);
  });

  it("names an end by its Feature and member, and says null where they cannot be read", () => {
    const { members, toSession } = shop();
    expect(nameEnd(members, toSession.to)).toEqual({ ...toSession.to, name: "Issue a session", memberName: "api" });
    expect(nameEnd(members, { projectId: PAY, featureId: toSession.to.featureId })).toMatchObject({ name: null, memberName: null });
  });

  it("checks both ends against the members' maps, naming each that is not a live Feature", () => {
    const { members, toSession, api } = shop();
    expect(handOverProblems(toSession, members)).toEqual([]);

    const retired = api.retiredFeatures[0]!.featureId;
    expect(handOverProblems({ from: { projectId: PAY, featureId: toSession.from.featureId }, to: { projectId: API, featureId: retired } }, members)).toEqual([
      `No member of this Workspace has the Project id ${PAY} on this machine now.`,
      "api's Feature map retired the Feature Old token; name the Feature that took its place.",
    ]);
    expect(handOverProblems({ from: toSession.from, to: { projectId: WEB, featureId: newFeatureId() } }, members)).toEqual([
      expect.stringContaining("stored in the member's own Feature map"),
    ]);
    const unreadable = members.map((member) => (member.projectId === API ? { ...member, map: null, note: "Its Feature map cannot be read." } : member));
    expect(handOverProblems(toSession, unreadable)).toEqual([expect.stringContaining("api's Feature map cannot be read")]);
  });
});
