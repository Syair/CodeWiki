import { describe, expect, it } from "vitest";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import type { ApiCallEvidence } from "./api-calls";
import { callTotals, foldCalls, visibleRequests, type ObservationSites } from "./call-folds";
import type { ConnectionEvidenceState, ConnectionVerdicts } from "./connection-drift-model";
import type { Connection, ConnectionId, ConnectionVerb } from "./workspace-map-file";
import { featureNodeId, workspaceMapModel, workspaceOverview, type MapMember } from "./workspace-map";

const W = newFeatureId() as string as ProjectId;
const A = newFeatureId() as string as ProjectId;
const C1 = "01M9EX00000000000000000C01" as ConnectionId;
const C2 = "01M9EX00000000000000000C02" as ConnectionId;

/** A request at `line` of `src/login.ts` that the route at `routeLine` of the session route serves. */
function request(method: "POST" | "DELETE", line: number, routeLine: number): ApiCallEvidence {
  const segments = [{ kind: "literal" as const, text: "api" }, { kind: "literal" as const, text: "session" }];
  return {
    call: { path: "/api/session", segments, method, absolute: false, file: "src/login.ts", line, text: `fetch("/api/session")` },
    route: { path: "/api/session", segments, method, framework: "next-app", file: "src/app/api/session/route.ts", line: routeLine },
    certainty: "certain",
  };
}

const logInSite: ReferenceAnchor = { kind: "symbol", path: "src/login.ts", symbol: "logIn" };
const logOutSite: ReferenceAnchor = { kind: "symbol", path: "src/login.ts", symbol: "logOut" };
const postSite: ReferenceAnchor = { kind: "symbol", path: "src/app/api/session/route.ts", symbol: "POST" };
const deleteSite: ReferenceAnchor = { kind: "symbol", path: "src/app/api/session/route.ts", symbol: "DELETE" };

/**
 * `web`'s "Log in" makes two requests of `api`'s "Issue a session": POST,
 * sited in `logIn` and served by `POST`, and DELETE, sited in `logOut` and
 * served by `DELETE`. "Log in" also hands over to "Issue a session".
 */
function shop() {
  const session = testFeature("Issue a session", { files: ["src/app/api/session/route.ts"] });
  const logIn = testFeature("Log in", { files: ["src/login.ts"] });
  logIn.handsOverTo = [{ projectId: A, featureId: session.featureId }];
  const members: MapMember[] = [
    { identity: "/web", name: "web", projectId: W, note: null, map: testMap([logIn]) },
    { identity: "/api", name: "api", projectId: A, note: null, map: testMap([session]) },
  ];
  const post = request("POST", 1, 1);
  const remove = request("DELETE", 2, 2);
  const sites = new Map<ApiCallEvidence, ObservationSites>([
    [post, { request: [logInSite], route: [postSite] }],
    [remove, { request: [logOutSite], route: [deleteSite] }],
  ]);
  return { members, logIn, session, post, remove, sitesOf: (evidence: ApiCallEvidence) => sites.get(evidence) ?? null };
}

type Shop = ReturnType<typeof shop>;

/** A Connection from "Log in" to "Issue a session" (or back), approved unless said, citing `cited`. */
function connection(
  { logIn, session }: Shop,
  cited: { projectId: ProjectId; reference: ReferenceAnchor }[],
  options: { id?: ConnectionId; verb?: ConnectionVerb; reverse?: boolean; unverified?: boolean } = {},
): Connection {
  const web = { kind: "feature" as const, projectId: W, featureId: logIn.featureId };
  const api = { kind: "feature" as const, projectId: A, featureId: session.featureId };
  return {
    connectionId: options.id ?? C1,
    from: options.reverse ? api : web,
    to: options.reverse ? web : api,
    verb: options.verb ?? "calls",
    note: "",
    evidence: cited.map(({ projectId, reference }) => ({ projectId, reference, capture: { state: "uncaptured" } })),
    ...(options.unverified && { unverified: true as const }),
  };
}

const coveringPost = [
  { projectId: W, reference: logInSite },
  { projectId: A, reference: postSite },
];

/** Every Connection's evidence judged `state`. */
const judged = (connections: readonly Connection[], state: ConnectionEvidenceState = "fresh"): ConnectionVerdicts =>
  Object.fromEntries(connections.map(({ connectionId }) => [connectionId, { state, evidence: [] }])) as ConnectionVerdicts;

function fold(shopped: Shop, connections: Connection[], state: ConnectionEvidenceState = "fresh") {
  const model = workspaceMapModel(shopped.members, [{ from: "/web", to: "/api", evidence: [shopped.post, shopped.remove] }], {
    connections,
    verdicts: judged(connections, state),
  });
  return { model, folds: foldCalls(model.calls, model.connections, shopped.sitesOf) };
}

describe("foldCalls", () => {
  it("folds only the requests an approved, Fresh calls Connection cites, keeping the rest of the call an arrow", () => {
    const shopped = shop();
    const { model, folds } = fold(shopped, [connection(shopped, coveringPost)]);

    expect(folds).toEqual([{ call: 0, connectionId: C1, covered: expect.objectContaining({ evidence: [shopped.post] }) }]);
    // The covered request is still the call's: nothing of the model is dropped.
    expect(model.calls[0]!.evidence).toEqual([shopped.post, shopped.remove]);

    const { arrows } = workspaceOverview(model, model.externals, folds);
    const call = arrows.find((arrow) => arrow.kind === "call");
    expect(call?.kind === "call" && call.call.evidence).toEqual([shopped.remove]);
    expect(call?.id).toBe("call:0");
    expect(arrows.find((arrow) => arrow.kind === "connection")).toMatchObject({ folded: 1 });
  });

  it("draws no arrow for a call whose every request a Connection covers, and the raw map draws it whole", () => {
    const shopped = shop();
    const { model, folds } = fold(shopped, [
      connection(shopped, [...coveringPost, { projectId: W, reference: logOutSite }, { projectId: A, reference: deleteSite }]),
    ]);

    expect(folds[0]!.covered.evidence).toEqual([shopped.post, shopped.remove]);
    const folded = workspaceOverview(model, model.externals, folds);
    expect(folded.arrows.filter((arrow) => arrow.kind === "call")).toEqual([]);
    expect(folded.arrows.find((arrow) => arrow.kind === "connection")).toMatchObject({ folded: 2 });
    const raw = workspaceOverview(model);
    expect(raw.arrows.find((arrow) => arrow.kind === "call")).toMatchObject({ id: "call:0", call: model.calls[0] });
    expect(raw.arrows.find((arrow) => arrow.kind === "connection")).not.toHaveProperty("folded");
    // A fold draws the same two Features: no Feature leaves its frame for the "+N" box.
    expect(folded.frames).toEqual(raw.frames);
  });

  it("does not fold on equal ends when the Connection cites unrelated code", () => {
    const shopped = shop();
    const unrelated: ReferenceAnchor = { kind: "symbol", path: "src/login.ts", symbol: "renderForm" };
    expect(fold(shopped, [connection(shopped, [{ projectId: W, reference: unrelated }, { projectId: A, reference: postSite }])]).folds).toEqual([]);
    expect(fold(shopped, [connection(shopped, [])]).folds).toEqual([]);
  });

  it("does not fold when the Connection cites only one end of the request", () => {
    const shopped = shop();
    expect(fold(shopped, [connection(shopped, [{ projectId: W, reference: logInSite }])]).folds).toEqual([]);
    // The right Reference under the other member is not a citation of this one.
    expect(fold(shopped, [connection(shopped, [{ projectId: A, reference: logInSite }, { projectId: A, reference: postSite }])]).folds).toEqual([]);
  });

  it("does not fold into a Connection with another verb", () => {
    const shopped = shop();
    for (const verb of ["triggers", "publishes-to", "consumes-from"] as const) {
      expect(fold(shopped, [connection(shopped, coveringPost, { verb })]).folds).toEqual([]);
    }
  });

  it("does not fold into a Connection the other way round", () => {
    const shopped = shop();
    expect(fold(shopped, [connection(shopped, coveringPost, { reverse: true })]).folds).toEqual([]);
  });

  it("does not fold into an unverified Connection", () => {
    const shopped = shop();
    expect(fold(shopped, [connection(shopped, coveringPost, { unverified: true })]).folds).toEqual([]);
  });

  it("does not fold into a Connection whose evidence drifted, broke, or was not compared", () => {
    const shopped = shop();
    for (const state of ["stale", "broken", "unknown", "uncaptured", "gap"] as const) {
      expect(fold(shopped, [connection(shopped, coveringPost)], state).folds).toEqual([]);
    }
    // Not judged at all.
    const model = workspaceMapModel(shopped.members, [{ from: "/web", to: "/api", evidence: [shopped.post] }], {
      connections: [connection(shopped, coveringPost)],
    });
    expect(foldCalls(model.calls, model.connections, shopped.sitesOf)).toEqual([]);
  });

  it("does not fold a request whose sites cannot be anchored", () => {
    const shopped = shop();
    const model = workspaceMapModel(shopped.members, [{ from: "/web", to: "/api", evidence: [shopped.post] }], {
      connections: [connection(shopped, coveringPost)],
      verdicts: judged([connection(shopped, coveringPost)]),
    });
    expect(foldCalls(model.calls, model.connections, () => null)).toEqual([]);
    expect(foldCalls(model.calls, model.connections, () => ({ request: [], route: [] }))).toEqual([]);
  });

  it("matches a cited path exactly, never case folded", () => {
    const shopped = shop();
    const shouted = { ...logInSite, path: "SRC/login.ts" };
    expect(fold(shopped, [connection(shopped, [{ projectId: W, reference: shouted }, { projectId: A, reference: postSite }])]).folds).toEqual([]);
    const lines: ReferenceAnchor = { kind: "lines", path: "src/login.ts", lines: [1, 1] };
    // A line range of the same code is another Reference than its symbol.
    expect(fold(shopped, [connection(shopped, [{ projectId: W, reference: lines }, { projectId: A, reference: postSite }])]).folds).toEqual([]);
  });

  // Review of PR #208, finding 2: one cited symbol pair cannot name two requests.
  it("folds neither of two requests whose sites are the same References", () => {
    const shopped = shop();
    const shared = { request: [logInSite], route: [postSite] };
    const sitesOf = (evidence: ApiCallEvidence) => (evidence === shopped.post || evidence === shopped.remove ? shared : null);
    const connections = [connection(shopped, coveringPost)];
    const model = workspaceMapModel(shopped.members, [{ from: "/web", to: "/api", evidence: [shopped.post, shopped.remove] }], {
      connections,
      verdicts: judged(connections),
    });
    expect(foldCalls(model.calls, model.connections, sitesOf)).toEqual([]);
    // The same request read once is still one request.
    const once = workspaceMapModel(shopped.members, [{ from: "/web", to: "/api", evidence: [shopped.post] }], {
      connections,
      verdicts: judged(connections),
    });
    expect(foldCalls(once.calls, once.connections, sitesOf)).toHaveLength(1);
  });

  it("audit: two different Feature pairs cannot both fold one request", () => {
    const first = shop();
    const other = testFeature("Retry login", { files: ["src/login.ts"] });
    first.members[0]!.map = testMap([first.logIn, other]);
    const second = { ...first, logIn: other };
    const connections = [connection(first, coveringPost), connection(second, coveringPost, { id: C2 })];
    const model = workspaceMapModel(first.members, [{ from: "/web", to: "/api", evidence: [first.post] }], {
      connections, verdicts: judged(connections),
    });
    const folds = foldCalls(model.calls, model.connections, first.sitesOf);
    const diagram = workspaceOverview(model, model.externals, folds);
    expect(new Set(model.calls.flatMap(call => call.evidence)).size).toBe(1);
    expect({ folded: folds.length, visible: diagram.arrows.some(a => a.kind === "call") })
      .toEqual({ folded: 0, visible: true });
  });

  it("counts a request once across projections, copied evidence and visibility changes", () => {
    const first = shop();
    const other = testFeature("Retry login", { files: ["src/login.ts"] });
    first.members[0]!.map = testMap([first.logIn, other]);
    const { model, folds } = fold(first, [connection(first, coveringPost)]);
    expect(folds).toHaveLength(1);
    const totals = callTotals(structuredClone(model.calls), structuredClone(folds));
    expect(totals).toMatchObject({ requests: 2, foldedRequests: 1, foldedConnections: 1 });
    expect(visibleRequests(totals, false, new Set())).toBe(2);
    expect(visibleRequests(totals, false, new Set(["connection"]))).toBe(2);
    expect(visibleRequests(totals, false, new Set(["call"]))).toBe(1);
    expect(visibleRequests(totals, false, new Set(["call", "connection"]))).toBe(0);
    expect(visibleRequests(totals, true, new Set(["call"]))).toBe(0);
    expect(visibleRequests(totals, true, new Set(["connection"]))).toBe(2);
  });

  it("counts one source request across possible destinations even when a route has no Feature", () => {
    const first = shop();
    const { model, folds } = fold(first, [connection(first, coveringPost)]);
    const totals = callTotals(model.calls, folds, [
      { from: "/web", to: "/api", evidence: [first.post, first.remove] },
      { from: "/web", to: "/other-api", evidence: [structuredClone(first.remove)] },
      { from: "/another-web", to: "/api", evidence: [structuredClone(first.post)] },
    ]);
    expect(totals).toMatchObject({ requests: 3, projectedRequests: 2 });
    expect(visibleRequests(totals, false, new Set())).toBe(2);
    expect(visibleRequests(totals, true, new Set())).toBe(2);
    expect(visibleRequests(totals, false, new Set(["connection"]))).toBe(1);
    expect(visibleRequests(totals, false, new Set(["call"]))).toBe(1);
  });

  it("keeps same-line requests with different offsets distinct and refuses ambiguous routes", () => {
    const first = shop();
    const { model } = fold(first, [connection(first, coveringPost)]);
    const call = model.calls[0]!;
    const another = structuredClone(first.post);
    another.call.offset = 35;
    first.post.call.offset = 10;
    call.evidence = [first.post, another];
    const sites = () => ({ request: [logInSite], route: [postSite] });
    expect(callTotals(model.calls, []).requests).toBe(2);
    expect(foldCalls(model.calls, model.connections, sites)).toEqual([]);
    another.call.offset = 10;
    another.route.offset = 99;
    expect(callTotals(model.calls, []).requests).toBe(1);
    expect(foldCalls(model.calls, model.connections, sites)).toEqual([]);
    call.evidence = [{ ...first.post, certainty: "guess" }];
    expect(foldCalls(model.calls, model.connections, sites)).toEqual([]);
  });

  it("leaves a request two Connections cover as a derived arrow, since which one it belongs to is a guess", () => {
    const shopped = shop();
    const { folds } = fold(shopped, [connection(shopped, coveringPost), connection(shopped, coveringPost, { id: C2 })]);
    expect(folds).toEqual([]);
  });

  it("keeps a Hand-over between the same two Features a separate arrow, folded or not", () => {
    const shopped = shop();
    const { model, folds } = fold(shopped, [connection(shopped, coveringPost)]);
    const ends = [featureNodeId(W, shopped.logIn.featureId), featureNodeId(A, shopped.session.featureId)];

    for (const overview of [workspaceOverview(model, model.externals, folds), workspaceOverview(model)]) {
      const handOver = overview.arrows.filter((arrow) => arrow.kind === "hand-over");
      expect(handOver.map(({ from, to }) => [from, to])).toEqual([ends]);
      expect(handOver[0]).not.toHaveProperty("folded");
    }
  });

  it("folds the same requests whatever order the Connections and citations are in, and after a rename", () => {
    const shopped = shop();
    const other = connection(shopped, [{ projectId: W, reference: logOutSite }, { projectId: A, reference: deleteSite }], { id: C2, verb: "triggers" });
    const reading = (folds: ReturnType<typeof foldCalls>) =>
      folds.map((each) => [each.call, each.connectionId, each.covered.evidence]).sort();

    const first = fold(shopped, [connection(shopped, coveringPost), other]);
    const reordered = fold(shopped, [other, connection(shopped, [...coveringPost].reverse())]);
    expect(reading(reordered.folds)).toEqual(reading(first.folds));

    const members = shopped.members.map((member) =>
      member.identity === "/web" ? { ...member, map: testMap([{ ...shopped.logIn, name: "Sign in" }]) } : member,
    );
    const model = workspaceMapModel(members, [{ from: "/web", to: "/api", evidence: [shopped.post, shopped.remove] }], {
      connections: [connection(shopped, coveringPost)],
      verdicts: judged([connection(shopped, coveringPost)]),
    });
    expect(reading(foldCalls(model.calls, model.connections, shopped.sitesOf))).toEqual(reading(first.folds));
    // And on a repeated read.
    expect(reading(fold(shopped, [connection(shopped, coveringPost), other]).folds)).toEqual(reading(first.folds));
  });
});
