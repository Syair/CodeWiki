import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FlowLayout } from "@/lib/util/flow-layout";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureUrl } from "@/lib/wiki/placement/reader-url";
import { workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";
import { connectionLabel, foldedConnectionLabel, type WorkspaceMapView } from "@/lib/wiki/workspace/workspace-map-read";
import { callTotals, foldCalls, type CallFold } from "@/lib/wiki/workspace/call-folds";
import type { ApiCallEvidence } from "@/lib/wiki/workspace/api-calls";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import type { Connection, ConnectionId, External } from "@/lib/wiki/workspace/workspace-map-file";
import {
  aloneNodeId,
  externalNodeId,
  featureNodeId,
  frameNodeId,
  noteNodeId,
  workspaceMapModel,
  workspaceMapStop,
  workspaceOverview,
  type MapMember,
} from "@/lib/wiki/workspace/workspace-map";
import { testFeature, testMap } from "@/test/feature-map";
import { WorkspaceFeatureMap } from "./workspace-feature-map";

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace/map", useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const W = newFeatureId() as string as ProjectId;
const A = newFeatureId() as string as ProjectId;
const WORKSPACE = { id: "ws1", name: "Shop" };

/**
 * `web`'s "Log in" hands over to `api`'s "Issue a session", which hands over
 * to "Refresh a token"; `web`'s "Browse" hands over to "Log in" too, and
 * `api`'s "Report health" has no hand-over. `worker` is not on the map.
 */
function shop() {
  const auth = newFeatureDomainId();
  const refresh = testFeature("Refresh a token", { domainId: auth });
  const session = testFeature("Issue a session", { domainId: auth });
  session.handsOverTo = [{ featureId: refresh.featureId }];
  const health = testFeature("Report health");
  const logIn = testFeature("Log in");
  logIn.handsOverTo = [{ projectId: A, featureId: session.featureId, unverified: true }];
  const browse = testFeature("Browse");
  browse.handsOverTo = [{ featureId: logIn.featureId }];
  const members: MapMember[] = [
    { identity: "/web", name: "web", projectId: W, note: null, map: testMap([logIn, browse]) },
    {
      identity: "/api",
      name: "api",
      projectId: A,
      note: null,
      map: testMap([session, refresh, health], [{ domainId: auth, name: "Auth", parentDomainId: null }]),
    },
    { identity: "/worker", name: "worker", projectId: null, map: null, note: "Its wiki has no Project id." },
  ];
  return { model: workspaceMapModel(members), session, logIn, browse, refresh, health };
}

/** One overview laid out as the server lays it out, with a layout that gives every box a place. */
function laidOf(flow: ReturnType<typeof workspaceOverview>): WorkspaceMapView["laid"] {
  // The boxes the layout gives a frame: a note only when it has no Feature, a "+N" only when some have no hand-over.
  const ids = flow.frames.flatMap((frame) => [
    frameNodeId(frame.identity),
    ...(frame.features.length + frame.alone.length === 0 ? [noteNodeId(frame.identity)] : []),
    ...(frame.alone.length > 0 ? [aloneNodeId(frame.identity)] : []),
    ...frame.features.map((box) => box.id),
  ]).concat(flow.externals.map((box) => box.id));
  const layout: FlowLayout = {
    width: 800,
    height: 400,
    boxes: Object.fromEntries(ids.map((id, index) => [id, { x: index * 10, y: 0, width: 100, height: 40 }])),
    arrows: Object.fromEntries(
      flow.arrows.map((arrow) => [
        arrow.id,
        { points: [{ x: 0, y: 0 }, { x: 50, y: 0 }], label: arrow.kind === "connection" ? { x: 10, y: 0, width: 60, height: 18 } : null },
      ]),
    ),
  };
  const labels = Object.fromEntries(
    flow.arrows.flatMap((arrow) =>
      arrow.kind === "connection"
        ? [[arrow.id, arrow.folded ? foldedConnectionLabel(arrow.connection, arrow.folded) : connectionLabel(arrow.connection)]]
        : [],
    ),
  );
  return { flow, layout, labels };
}

/** The view as the server hands it over, the requests `folds` cover drawn as their Connections. */
function viewOf(
  built: ReturnType<typeof workspaceMapModel>,
  place = { member: null, feature: null } as Parameters<typeof workspaceMapStop>[1],
  state: WorkspaceMapState = { status: "ok", externals: [], connections: [], handOvers: [], revision: "none" },
  folds: CallFold[] = [],
): WorkspaceMapView {
  const externals = state.status === "ok" ? state.externals : built.externals;
  const { selection, externalSelection, connectionSelection, missing } = workspaceMapStop(built, place);
  return {
    laid: laidOf(workspaceOverview(built, externals, folds)),
    rawLaid: folds.length > 0 ? laidOf(workspaceOverview(built, externals)) : null,
    folds,
    callTotals: callTotals(built.calls, folds),
    truncatedMembers: [],
    selection,
    selectionUrl: selection ? featureUrl(selection.projectId, selection.feature) : null,
    externalSelection: externalSelection ?? null,
    connectionSelection: connectionSelection ?? null,
    missing,
    gaps: built.gaps,
    callGaps: built.callGaps,
    connections: built.connections,
    state,
    storedHandOvers: [],
  };
}

/** A finished Relationship discovery run of `workspaceId`, waiting for review with one committable candidate. */
function discoveryRun(workspaceId: string) {
  const evidence = {
    id: `e_${"1".repeat(64)}`, method: "GET", requestPath: "/session", routePath: "/session",
    caller: { path: "src/a.ts", line: 1, attribution: "symbol" }, route: { path: "src/b.ts", line: 1, attribution: "symbol" },
    preferred: true, routeMatch: "exact", ownership: "inferred", ownershipReason: "Inferred.", alternativeRoutes: 0,
    competingRoutes: [], routingComplete: true,
  };
  const end = { projectId: W, featureId: newFeatureId(), memberName: "web", featureName: "Log in", goal: "", boundary: "" };
  const pending = {
    id: `run-of-${workspaceId}`, workspaceId, phase: "complete", step: "finished",
    agent: { id: "deepseek", model: null, effort: null },
    startedAt: "", updatedAt: "", lastActivityAt: "", heartbeatAt: "",
    usage: { requests: 1, calls: 1 },
    diagnostics: {
      discovered: 1, lowerBound: false, duplicateApproved: 0, duplicateUnverified: 0, evaluated: 1, validated: 1, unjudged: 0,
      deferredByTokens: 0, deferredByRows: 0, deferredByCalls: 0, remainingUnattempted: 0, samplesOmitted: 0, unresolvedOwnership: 0,
      unresolvedRequests: 0, unmatchedRequests: 0, pairsDeferred: 0, routeComparisons: 1, incompleteRouteShapes: 0,
      incompleteRouteRequests: 0, gaps: [], gapsOmitted: 0, budgetStop: null, mode: "native",
    },
    proposal: {
      workspaceRevision: "none",
      rows: [{
        candidateId: `c_${"1".repeat(64)}`, verb: "calls", from: end, to: { ...end, projectId: A, memberName: "api" },
        evidence: [evidence], omittedSamples: 0, decision: "connection", evidenceIds: [evidence.id], justification: "Calls.",
        committable: true, ownershipConfirmed: false, reason: null,
      }],
    },
  };
  return pending;
}

describe("WorkspaceFeatureMap", () => {

  // Review finding 2 of PR #207: one Workspace's discovery proposal never shows on another's map.
  it("names an incomplete scan without claiming that no code makes cross-member requests", () => {
    const { model } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={{ ...viewOf(model), truncatedMembers: ["api"] }} />);
    expect(screen.getByText(/incomplete.*api/i)).toBeVisible();
    expect(screen.queryByText(/No member.s code requests/)).toBeNull();
  });

  it("starts Relationship discovery afresh for another Workspace, and keeps it through a refresh of the same one", async () => {
    const { model } = shop();
    const pending = discoveryRun("ws1");
    const reads: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes("/relationship-discovery")) return Response.json({ agents: [] });
      reads.push(url);
      return Response.json({ run: url.endsWith("id=ws1") ? pending : null });
    }));
    const { rerender } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model)} />);
    expect(await screen.findByRole("list", { name: "Discovered candidates" })).toBeInTheDocument();

    // A refresh of the same Workspace at a new revision keeps the review where it is.
    const next: WorkspaceMapState = { status: "ok", externals: [], connections: [], handOvers: [], revision: `sha256:${"c".repeat(32)}` };
    rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, next)} />);
    expect(screen.getByRole("list", { name: "Discovered candidates" })).toBeInTheDocument();
    expect(reads).toHaveLength(1);

    rerender(<WorkspaceFeatureMap workspace={{ id: "ws2", name: "Other" }} view={viewOf(model)} />);
    expect(screen.queryByRole("list", { name: "Discovered candidates" })).not.toBeInTheDocument();
    await waitFor(() => expect(reads.at(-1)).toBe("/api/workspaces/relationship-discovery?id=ws2"));
    expect(screen.queryByRole("list", { name: "Discovered candidates" })).not.toBeInTheDocument();
  });
  it("draws every member's Features as boxes that select them, with a hand-over across members dashed and said in words", () => {
    const { model, session, logIn } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model)} />);

    const web = within(screen.getByRole("list", { name: "Features of web that hand over" }));
    expect(web.getByRole("link", { name: "Log in" }).getAttribute("href")).toBe(
      workspaceMapUrl("ws1", { member: W, feature: logIn.featureId }),
    );
    // A box names the top-level Feature domain its Feature sits in.
    expect(screen.getByRole("link", { name: /Issue a session\s*Auth/ })).toBeTruthy();
    expect(document.querySelector("[data-member-note]")!.textContent).toBe("Its wiki has no Project id.");

    const lines = [...document.querySelectorAll("g[data-flow-arrow]")];
    expect(lines.map((line) => line.getAttribute("data-across-members"))).toEqual(["true", "false", "false"]);
    expect(lines[0]!.querySelector("path")!.getAttribute("stroke-dasharray")).toMatch(/\d/);

    const across = document.querySelector<HTMLElement>("[data-across-hand-overs]")!;
    expect(across.textContent).toBe("Done with Log in in web, the user goes on to Issue a session in api.not verified");
    expect(within(across).getByRole("link", { name: "Issue a session" }).getAttribute("href")).toBe(
      workspaceMapUrl("ws1", { member: A, feature: session.featureId }),
    );
  });

  it("puts a member's Features with no hand-over in one +N box that leads to their list", () => {
    const { model, health } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model)} />);

    const box = document.querySelector<HTMLAnchorElement>("[data-alone-box='api']")!;
    expect(box.textContent).toBe("+1with no hand-over");
    const list = document.getElementById(box.getAttribute("href")!.slice(1))!;
    expect(within(list).getByRole("link", { name: health.name }).getAttribute("href")).toBe(
      workspaceMapUrl("ws1", { member: A, feature: health.featureId }),
    );
  });

  it("lights the whole path through a selected Feature across members, and reads it beside the map", () => {
    const { model, session, logIn, browse, refresh } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: A, feature: session.featureId })} />);

    const box = screen.getByRole("link", { name: /Issue a session/, current: true });
    // A selected box closes the selection, as the member's own overview does.
    expect(box.getAttribute("href")).toBe(workspaceMapUrl("ws1"));
    const emphasis = (name: string) => document.querySelector(`[data-feature-box='${name}']`)!.getAttribute("data-emphasis");
    expect([browse.name, logIn.name, refresh.name].map(emphasis)).toEqual(["lit", "lit", "lit"]);
    expect(document.querySelector("[data-alone-box='api']")!.className).toContain("text-muted-foreground");

    const detail = within(document.querySelector<HTMLElement>("[data-selected-feature]")!);
    expect(detail.getByText("Feature of api · Auth")).toBeTruthy();
    expect(document.querySelector("[data-reached-from]")!.textContent).toBe("Log in in web");
    expect(document.querySelector("[data-goes-to]")!.textContent).toBe(refresh.name);
    expect(detail.getByRole("link", { name: "Close" }).getAttribute("href")).toBe(workspaceMapUrl("ws1"));
    expect(detail.getByRole("link", { name: /Open in api.s Feature map/ }).getAttribute("href")).toBe(featureUrl(A, session));

    const crumbs = within(screen.getByRole("navigation", { name: "Levels of the Workspace map" }));
    expect(crumbs.getByRole("link", { name: "Shop" }).getAttribute("href")).toBe(`/w/ws1?m=${A}&f=${session.featureId}`);
    expect(crumbs.getByRole("link", { name: "Feature map" }).getAttribute("href")).toBe(workspaceMapUrl("ws1"));
    expect(crumbs.getByText("Issue a session").getAttribute("aria-current")).toBe("location");
  });

  it("says what a URL named that the map does not hold, and selects nothing", () => {
    const { model } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: W, feature: newFeatureId() })} />);
    expect(screen.getByRole("status").textContent).toBe("web's Feature map does not hold that Feature now. Nothing is selected.");
    expect(document.querySelector("[data-selected-feature]")).toBeNull();
  });

  it("draws an API call dotted from the calling Feature to the serving one, lists it with its evidence, and reads it on both ends", () => {
    const checkout = testFeature("Check out", { files: ["src/cart.ts"] });
    const orders = testFeature("Create an order", { files: ["src/app/api/orders/route.ts"] });
    const segments = [{ kind: "literal" as const, text: "api" }, { kind: "literal" as const, text: "orders" }];
    const evidence = {
      call: { path: "/api/orders", segments, method: "POST" as const, absolute: false, file: "src/cart.ts", line: 7, text: 'fetch("/api/orders")' },
      route: { path: "/api/orders", segments, method: "POST" as const, framework: "next-app" as const, file: "src/app/api/orders/route.ts", line: 2 },
      certainty: "certain" as const,
    };
    const built = workspaceMapModel(
      [
        { identity: "/web", name: "web", projectId: W, note: null, map: testMap([checkout]) },
        { identity: "/api", name: "api", projectId: A, note: null, map: testMap([orders]) },
      ],
      [{ from: "/web", to: "/api", evidence: [evidence] }],
    );
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, { member: A, feature: orders.featureId })} />);

    const line = document.querySelector("g[data-flow-arrow][data-arrow-kind='call']")!;
    expect(line.querySelector("path")!.getAttribute("stroke-dasharray")).toBe("1.5 3");
    expect(line.getAttribute("data-emphasis")).toBe("lit");

    const listed = document.querySelector<HTMLElement>("[data-calls] li")!;
    expect(listed.getAttribute("aria-label")).toBe("Check out in web calls POST /api/orders, served by Create an order in api.");
    expect(listed.textContent).toContain('src/cart.ts:7 fetch("/api/orders") → src/app/api/orders/route.ts:2');

    const calledBy = document.querySelector<HTMLElement>("[data-called-by]")!;
    expect(within(calledBy).getByRole("link", { name: "Check out" }).getAttribute("href")).toBe(
      workspaceMapUrl("ws1", { member: W, feature: checkout.featureId }),
    );
  });

  it("draws each External as its own box outside every frame, which a screen reader hears and which selects it", () => {
    const { model } = shop();
    const externals: WorkspaceMapState = {
      status: "ok",
      revision: "sha256:0123",
      connections: [],
      handOvers: [],
      externals: [
        { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Pulls orders every hour." },
        { key: "stripe", kind: "third-party-api", name: "Stripe", note: "" },
      ],
    };
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, externals)} />);

    const onMap = within(screen.getByRole("list", { name: "Externals on the map" }));
    const box = onMap.getByRole("link", { name: "External Order sync: workflow, key n8n:order-sync." });
    expect(box.closest("[data-member-frame]")).toBeNull();
    expect(onMap.getByRole("link", { name: "External Stripe: third-party api, key stripe." })).toBeTruthy();
    expect(box.getAttribute("href")).toBe(workspaceMapUrl("ws1", { external: "n8n:order-sync" }));
    const entry = document.querySelector<HTMLElement>("[data-external='n8n:order-sync']")!;
    expect(entry.textContent).toContain("Pulls orders every hour.");
    expect(within(entry).getByRole("button", { name: "Edit Order sync" })).toBeTruthy();
    expect(within(entry).getByRole("button", { name: "Remove Order sync" })).toBeTruthy();
  });

  it("reports a workspace-map.json it cannot use, offers no change, and still draws the members", () => {
    const { model } = shop();
    const externals: WorkspaceMapState = {
      status: "unavailable",
      path: "/saved/workspace-map.json",
      message: "/saved/workspace-map.json was written by a newer CodeWiki (schemaVersion 2; this one reads 1). It is kept as it is.",
    };
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, externals)} />);

    expect(document.querySelector("[data-externals-problem]")!.textContent).toContain("written by a newer CodeWiki");
    expect(screen.queryByRole("button", { name: "Add External" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Externals on the map" })).toBeNull();
    expect(screen.getByRole("list", { name: "Features of web that hand over" })).toBeTruthy();
  });

  describe("Connections", () => {
    const ORDER_SYNC: External = { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Hourly." };
    const id = () => newFeatureId() as string as ConnectionId;

    /**
     * `web`'s "Log in" publishes to Order sync, which triggers `api`'s
     * "Report health"; a third Connection names a Feature `api` does not hold.
     */
    function connected() {
      const built = shop();
      const missing = newFeatureId();
      const connections: Connection[] = [
        {
          connectionId: id(),
          from: { kind: "feature", projectId: W, featureId: built.logIn.featureId },
          to: { kind: "external", key: ORDER_SYNC.key },
          verb: "publishes-to",
          note: "On every order.",
          evidence: [
            {
              projectId: W,
              reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" },
              capture: {
                state: "captured",
                contentHash: "h",
                snapshot: { commit: "abc123def456", clean: true },
                capturedAt: "2026-12-01T00:00:00.000Z",
              },
            },
          ],
        },
        {
          connectionId: id(),
          from: { kind: "external", key: ORDER_SYNC.key },
          to: { kind: "feature", projectId: A, featureId: built.health.featureId },
          verb: "triggers",
          note: "",
          evidence: [],
        },
        {
          connectionId: id(),
          from: { kind: "external", key: ORDER_SYNC.key },
          to: { kind: "feature", projectId: A, featureId: missing },
          verb: "calls",
          note: "",
          evidence: [],
        },
      ];
      const model = workspaceMapModel(built.model.members, [], { externals: [ORDER_SYNC], connections });
      const state: WorkspaceMapState = { status: "ok", externals: [ORDER_SYNC], connections, handOvers: [], revision: "sha256:1" };
      return { ...built, model, state, missing, connections };
    }

    it("draws each Connection as a dash-dot arrow with its verb, and says it as a sentence", () => {
      const { model, state, logIn, health } = connected();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);

      const arrows = document.querySelectorAll<SVGGElement>("[data-arrow-kind='connection']");
      expect([...arrows].map((arrow) => [arrow.getAttribute("data-from"), arrow.getAttribute("data-to")])).toEqual([
        [featureNodeId(W, logIn.featureId), externalNodeId(ORDER_SYNC.key)],
        [externalNodeId(ORDER_SYNC.key), featureNodeId(A, health.featureId)],
      ]);
      expect(arrows[0]!.querySelector("path")!.getAttribute("stroke-dasharray")).toBe("8 3 1.5 3");
      const drawn = within(document.querySelector<HTMLElement>("[data-connections-drawn]")!);
      expect(drawn.getByLabelText("Log in in web publishes to Order sync.")).toBeTruthy();
      expect(drawn.getByLabelText("Order sync triggers Report health in api.")).toBeTruthy();
      // A Feature a Connection reaches is on the map, not in the "+N" box.
      expect(within(screen.getByRole("list", { name: "Features of api that hand over" })).getByRole("link", { name: "Report health" })).toBeTruthy();
      const gaps = document.querySelector<HTMLElement>("[data-connection-gaps]")!;
      // One period: the reason sits in parentheses inside the sentence.
      expect(gaps.textContent).toContain("(api's Feature map does not hold it now).");
    });

    it("lights the path from a Feature through an External to another member's Feature, and lists its Connections", () => {
      const { model, state, logIn } = connected();
      const place = { member: W, feature: logIn.featureId };
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, place, state)} />);

      const lit = [...document.querySelectorAll("[data-arrow-kind='connection'][data-emphasis='lit']")];
      expect(lit).toHaveLength(2);
      expect(document.querySelector(`[data-external-box='${ORDER_SYNC.key}']`)!.getAttribute("data-emphasis")).toBe("lit");
      expect(document.querySelector("[data-feature-box='Report health']")!.getAttribute("data-emphasis")).toBe("lit");
      const out = document.querySelector<HTMLElement>("[data-selected-feature] [data-connections-out]")!;
      expect(within(out).getByLabelText("Log in in web publishes to Order sync.").textContent).toContain("On every order.");
    });

    describe("the panel beside the map (COD-303)", () => {
      const sel = (connectionId: ConnectionId) => ({ member: null, feature: null, connection: connectionId });

      it("selects a Connection: its panel keeps what it asserts, its evidence, its review and its drift apart", () => {
        const { model, state, connections, logIn } = connected();
        const [published] = connections;
        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, sel(published!.connectionId), state)} />);

        const panel = screen.getByRole("complementary", { name: "Log in in web publishes to Order sync." });
        const article = panel.querySelector<HTMLElement>(`[data-selected-connection='${published!.connectionId}']`)!;
        expect(within(article.querySelector<HTMLElement>("[data-connection-assertion]")!).getByText("On every order.")).toBeTruthy();
        expect(article.querySelector("[data-connection-review]")!.getAttribute("data-connection-review")).toBe("reviewed");
        expect(article.querySelector("[data-connection-source] [data-cited]")!.getAttribute("data-cited")).toContain("publishOrder");
        // Not judged in this fixture: said, never shown as Fresh.
        expect(article.querySelector("[data-connection-drift-state]")!.getAttribute("data-connection-drift-state")).toBe("unchecked");
        // Its arrow and its two ends are lit; the rest fades.
        expect(document.querySelector(`[data-connection-label='connection:${published!.connectionId}']`)!.getAttribute("data-selected")).toBe("true");
        expect(document.querySelector(`[data-feature-box='${logIn.name}']`)!.getAttribute("data-emphasis")).toBe("lit");
        expect(document.querySelector(`[data-external-box='${ORDER_SYNC.key}']`)!.getAttribute("data-emphasis")).toBe("lit");
        expect(document.querySelector("[data-feature-box='Report health']")!.getAttribute("data-emphasis")).toBe("faded");
        expect(screen.getByRole("navigation", { name: "Levels of the Workspace map" }).textContent).toContain("Connection: publishes to");
      });

      it("says Fresh evidence of an unverified Connection is not its approval", () => {
        const { model, state, connections } = connected();
        const unverified = { ...connections[0]!, unverified: true as const };
        const built = workspaceMapModel(model.members, [], {
          externals: [ORDER_SYNC],
          connections: [unverified, ...connections.slice(1)],
          verdicts: { [unverified.connectionId]: { state: "fresh", evidence: [] } } as never,
        });
        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, sel(unverified.connectionId), state)} />);

        const review = document.querySelector<HTMLElement>("[data-connection-review]")!;
        expect(review.getAttribute("data-connection-review")).toBe("unverified");
        expect(review.textContent).toContain("no person has approved it");
        expect(review.querySelector("[data-fresh-is-not-approval]")!.textContent).toContain("It is still not approved.");
        expect(document.querySelector("[data-connection-drift-state]")!.getAttribute("data-connection-drift-state")).toBe("fresh");
      });

      it("reaches a Connection's panel from its label on the map and from its Details link in the lists", () => {
        const { model, state, connections } = connected();
        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        const id = connections[0]!.connectionId;
        const label = document.querySelector(`[data-connection-label='connection:${id}']`)!;
        expect(label.getAttribute("href")).toBe(workspaceMapUrl("ws1", { connection: id }));
        // The label is for the pointer; a keyboard and a screen reader use the list's link.
        expect(label.getAttribute("tabindex")).toBe("-1");
        const drawn = within(document.querySelector<HTMLElement>("[data-connections-drawn]")!);
        expect(drawn.getByRole("link", { name: "Details: Log in in web publishes to Order sync." }).getAttribute("href")).toBe(
          workspaceMapUrl("ws1", { connection: id }),
        );
      });

      it("names a Connection the URL selects that the Workspace no longer holds, and selects nothing", () => {
        const { model, state } = connected();
        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, sel(id()), state)} />);
        expect(screen.getByRole("status").textContent).toContain("This Workspace has no Connection with that id now.");
        expect(screen.queryByRole("complementary")).toBeNull();
      });

      it("reads a selected Feature's owner, relations and Map evidence, and links its member's map only where its id opens it", () => {
        const { model, state, logIn } = connected();
        const place = { member: W, feature: logIn.featureId };
        const { unmount } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, place, state)} />);
        const panel = screen.getByRole("complementary", { name: "Log in" });
        expect(panel.textContent).toContain("Feature of web");
        expect(panel.querySelector("[data-goes-to]")).toBeTruthy();
        expect(panel.querySelector("[data-connections-out]")).toBeTruthy();
        expect(panel.querySelector("[data-feature-evidence]")!.textContent).toContain(logIn.evidence[0]!.reference.path);
        expect(panel.querySelector("[data-open-in-project]")!.getAttribute("href")).toBe(featureUrl(W, logIn));
        unmount();

        // Another checkout serves web's Project id here: the link would open the wrong one.
        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={{ ...viewOf(model, place, state), selectionUrl: null }} />);
        expect(document.querySelector("[data-open-in-project]")).toBeNull();
        expect(document.querySelector("[data-open-in-project-gap]")!.textContent).toContain("does not open its checkout on this machine");
      });

      it("offers in a panel's head what a caller adds about the subject, and nothing of its own", () => {
        const { model, state, connections, logIn } = connected();
        const subjects: unknown[] = [];
        const actions = (subject: unknown) => {
          subjects.push(subject);
          return <button type="button">Act on it</button>;
        };
        const { unmount } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, sel(connections[0]!.connectionId), state)} subjectActions={actions} />);
        expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Act on it" })).toBeTruthy();
        // The Feature end is carried by its ids; the External end is no member's.
        expect(subjects).toEqual([
          {
            kind: "connection",
            connectionId: connections[0]!.connectionId,
            sentence: "Log in in web publishes to Order sync.",
            features: [{ projectId: W, featureId: logIn.featureId }],
          },
        ]);
        unmount();

        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: W, feature: logIn.featureId }, state)} />);
        // Without a caller's action the head holds Close alone: no placeholder.
        expect(within(screen.getByRole("complementary")).queryAllByRole("button")).toHaveLength(0);
        expect(within(screen.getByRole("complementary")).getAllByRole("link", { name: "Close" })).toHaveLength(1);
      });

      // Review finding 3 of PR #216. The test renderer runs each effect once, as production React does.
      it("focuses the first panel a keyboard activation opens, and returns focus to its opener when it closes", () => {
        const { model, state, logIn } = connected();
        const { rerender } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        const box = document.querySelector<HTMLElement>(`[data-feature-box='${logIn.name}']`)!;
        box.focus();
        rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: W, feature: logIn.featureId }, state)} />);
        const heading = screen.getByRole("heading", { level: 2, name: logIn.name });
        expect(document.activeElement).toBe(heading);

        within(screen.getByRole("complementary")).getByRole("link", { name: "Close" }).focus();
        rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        expect(document.activeElement).toBe(document.querySelector(`[data-feature-box='${logIn.name}']`));
      });

      // Review of PR #216, second pass: an opener can be connected yet hidden by its filter.
      it("returns focus to the canvas's first control when the opener cannot take focus", () => {
        const { model, state, connections } = connected();
        const { rerender } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        const label = document.querySelector<HTMLElement>(`[data-connection-label='connection:${connections[0]!.connectionId}']`)!;
        label.focus();
        rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, sel(connections[0]!.connectionId), state)} />);
        expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2, name: "Log in in web publishes to Order sync." }));
        // Its filter hides the label with display: none, and a browser does not focus a hidden element.
        label.focus = () => {};
        within(screen.getByRole("complementary")).getByRole("link", { name: "Close" }).focus();
        rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Hand-overs" }));
      });

      it("returns focus to the canvas's first control when the opener is gone", () => {
        const { model, state, connections } = connected();
        const { rerender } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, sel(connections[0]!.connectionId), state)} />);
        within(screen.getByRole("complementary")).getByRole("link", { name: "Close" }).focus();
        rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Hand-overs" }));
      });

      it("moves focus to the panel's heading on a new selection, and not on the first render", () => {
        const { model, state, connections, logIn } = connected();
        const { rerender } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: W, feature: logIn.featureId }, state)} />);
        expect(document.activeElement).toBe(document.body);
        rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, sel(connections[0]!.connectionId), state)} />);
        expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2, name: "Log in in web publishes to Order sync." }));
      });

      it("leaves each kind of line off the canvas on request, keeps every list, and asks nothing of the server", async () => {
        const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => Response.json({ run: null }));
        vi.stubGlobal("fetch", fetchMock);
        const user = userEvent.setup();
        const { model, state } = connected();
        render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, undefined, state)} />);
        // What the panels below the map read on mount; the switches add nothing to it.
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        const reads = fetchMock.mock.calls.length;
        const canvas = () => document.querySelector<HTMLElement>("[data-map-filters]")!;
        const listed = () => document.querySelectorAll("[data-connections-drawn] [data-connection-item]").length;
        expect(canvas().getAttribute("data-map-filters")).toBe("hand-over connection call");
        const before = listed();

        await user.click(screen.getByRole("button", { name: "Connections", pressed: true }));
        expect(canvas().hasAttribute("data-hide-connection")).toBe(true);
        expect(canvas().getAttribute("data-map-filters")).toBe("hand-over call");
        expect(document.querySelector("[data-map-filter-status]")!.textContent).toContain("Not drawn: Connections.");
        await user.click(screen.getByRole("button", { name: "Hand-overs", pressed: true }));
        expect(canvas().hasAttribute("data-hide-hand-over")).toBe(true);
        // The lines are still laid out and listed: the filter is the canvas's style alone.
        expect(document.querySelectorAll("g[data-arrow-kind='connection']")).toHaveLength(2);
        expect(listed()).toBe(before);
        await user.click(screen.getByRole("button", { name: "Connections", pressed: false }));
        expect(canvas().hasAttribute("data-hide-connection")).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(reads);
        expect(fetchMock.mock.calls.every(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") === "GET")).toBe(true);
      });
    });

    it("selects an External: its panel lists the Connections both ways", () => {
      const { model, state } = connected();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: null, feature: null, external: ORDER_SYNC.key }, state)} />);

      const panel = document.querySelector<HTMLElement>("[data-selected-external]")!;
      expect(within(panel).getByRole("heading", { name: "Order sync" })).toBeTruthy();
      expect(within(panel.querySelector<HTMLElement>("[data-connections-in]")!).getByLabelText("Log in in web publishes to Order sync.")).toBeTruthy();
      expect(panel.querySelector("[data-connections-out]")!.children).toHaveLength(2);
      expect(document.querySelector(`[data-external-box='${ORDER_SYNC.key}']`)!.getAttribute("aria-current")).toBe("true");
    });
  });

  describe("API calls an approved Connection cites (COD-296)", () => {
    const C1 = "01M9EX00000000000000000C01" as ConnectionId;
    const segments = [{ kind: "literal" as const, text: "api" }, { kind: "literal" as const, text: "orders" }];
    const request = (method: "POST" | "DELETE", line: number): ApiCallEvidence => ({
      call: { path: "/api/orders", segments, method, absolute: false, file: "src/cart.ts", line, text: `fetch("/api/orders") ${method}` },
      route: { path: "/api/orders", segments, method, framework: "next-app", file: "src/app/api/orders/route.ts", line },
      certainty: "certain",
    });

    /**
     * `web`'s "Check out" POSTs and DELETEs `api`'s orders, which "Create an
     * order" serves; an approved, Fresh `calls` Connection between the two
     * cites the POST, and "Check out" also hands over to "Create an order".
     */
    function folded(sharedRequest = false) {
      const checkout = testFeature("Check out", { files: ["src/cart.ts"] });
      const web = sharedRequest ? [checkout, testFeature("Buy again", { files: ["src/cart.ts"] })] : [checkout];
      const orders = testFeature("Create an order", { files: ["src/app/api/orders/route.ts"] });
      checkout.handsOverTo = [{ projectId: A, featureId: orders.featureId }];
      const [post, remove] = [request("POST", 7), request("DELETE", 9)];
      const connection: Connection = {
        connectionId: C1,
        from: { kind: "feature", projectId: W, featureId: checkout.featureId },
        to: { kind: "feature", projectId: A, featureId: orders.featureId },
        verb: "calls",
        note: "Places the order.",
        evidence: [],
      };
      // Which References cover a request is call-folds.test.ts's; here the Connection cites the POST's.
      const cited = {
        request: [{ kind: "symbol" as const, path: "src/cart.ts", symbol: "placeOrder" }],
        route: [{ kind: "symbol" as const, path: "src/app/api/orders/route.ts", symbol: "POST" }],
      };
      connection.evidence = [
        { projectId: W, reference: cited.request[0]!, capture: { state: "uncaptured" } },
        { projectId: A, reference: cited.route[0]!, capture: { state: "uncaptured" } },
      ];
      const built = workspaceMapModel(
        [
          { identity: "/web", name: "web", projectId: W, note: null, map: testMap(web) },
          { identity: "/api", name: "api", projectId: A, note: null, map: testMap([orders]) },
        ],
        [{ from: "/web", to: "/api", evidence: [post, remove] }],
        { connections: [connection], verdicts: { [C1]: { state: "fresh", evidence: [] } } as never },
      );
      const folds = foldCalls(built.calls, built.connections, (evidence) => (evidence === post ? cited : null));
      const state: WorkspaceMapState = { status: "ok", externals: [], connections: [connection], handOvers: [], revision: "sha256:1" };
      return { built, state, folds, checkout, orders, post, remove };
    }

    const callArrows = () => document.querySelectorAll("g[data-flow-arrow][data-arrow-kind='call']");

    it("keeps unmatched requests in the denominator in both folded and raw views", async () => {
      const { built, state, folds, post, remove } = folded();
      const extra = { ...post, call: { ...post.call, file: "src/other.ts" } };
      const view = viewOf(built, undefined, state, folds);
      view.callTotals = callTotals(built.calls, folds, [{ from: "/web", to: "/api", evidence: [post, remove, extra] }]);
      view.callGaps = [{ fromMember: "web", toMember: "api", evidence: extra, reason: "No Feature cites this file." }];
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={view} />);
      const status = document.querySelector("[data-map-filter-status]");
      expect(status).toHaveTextContent("2 of 3 observed HTTP requests visible");
      expect(status).toHaveTextContent("1 request has no Feature pair");
      expect(document.querySelector("[data-call-gaps]")).toHaveTextContent("src/other.ts");
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Connections", pressed: true }));
      expect(status).toHaveTextContent("1 of 3");
      await user.click(screen.getByRole("button", { name: "Show raw API-call arrows" }));
      expect(status).toHaveTextContent("2 of 3");
    });

    it("does not tell the reader that a request still visible on another Feature pair is hidden", async () => {
      const user = userEvent.setup();
      const { built, state, folds } = folded(true);
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);
      await user.click(screen.getByRole("button", { name: "Connections", pressed: true }));
      expect(document.querySelector("[data-visible-requests]")).toHaveTextContent("2 of 2");
      expect(document.querySelector("[data-call-folds-summary]")).toHaveTextContent("1 request remains visible on other Feature pairs");
      await user.click(screen.getByRole("button", { name: "API calls", pressed: true }));
      expect(document.querySelector("[data-visible-requests]")).toHaveTextContent("0 of 2");
      expect(document.querySelector("[data-call-folds-summary]")).not.toHaveTextContent("remains visible");
    });

    it("draws a covered request as the Connection, counts it on the label, and keeps the rest a dotted arrow", () => {
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);

      expect(document.querySelector("[data-call-folds]")!.getAttribute("data-call-folds")).toBe("folded");
      expect(document.querySelector("[data-connection-label='connection:" + C1 + "']")!.textContent).toBe("calls · 1 request");
      expect(callArrows()).toHaveLength(1);
      // The Hand-over between the same two Features is its own arrow.
      expect(document.querySelectorAll("g[data-flow-arrow][data-arrow-kind='hand-over']")).toHaveLength(1);
      expect(screen.getByText("1 API call request is drawn as the approved Connection that cites it.")).toBeTruthy();
    });

    it("shows the raw arrows on request, and folds them again", async () => {
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);

      const toggle = screen.getByRole("button", { name: "Show raw API-call arrows" });
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      expect(toggle.getAttribute("aria-describedby")).toBe("workspace-map-folds");
      toggle.click();
      await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
      expect(document.querySelector("[data-call-folds]")!.getAttribute("data-call-folds")).toBe("raw");
      expect(document.querySelector("[data-connection-label='connection:" + C1 + "']")!.textContent).toBe("calls");
      expect(callArrows()).toHaveLength(1);
      toggle.click();
      await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("false"));
    });

    it("keeps the folded request reachable from the Connection, with its request and route", () => {
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);

      const item = within(document.querySelector<HTMLElement>("[data-connections-drawn]")!).getByLabelText(
        "Check out in web calls Create an order in api.",
      );
      const details = item.querySelector<HTMLDetailsElement>("[data-folded-calls]")!;
      expect(details.querySelector("summary")!.textContent).toBe("Drawn for 1 API call request it cites");
      expect(within(details).getByLabelText("Check out in web calls POST /api/orders, served by Create an order in api.").textContent).toContain(
        'src/cart.ts:7 fetch("/api/orders") POST → src/app/api/orders/route.ts:7',
      );
    });

    it("lists every call whole under the map, saying which requests the Connection is drawn for", () => {
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);

      const listed = document.querySelector<HTMLElement>("[data-calls] li")!;
      expect(listed.getAttribute("data-call-folded")).toBe("1");
      expect(listed.getAttribute("aria-label")).toBe(
        "Check out in web calls POST /api/orders, DELETE /api/orders, served by Create an order in api. 1 of its 2 requests drawn on the map as the Connection that cites them; the rest as this arrow.",
      );
      expect(listed.textContent).toContain("src/cart.ts:7");
      expect(listed.textContent).toContain("src/cart.ts:9");
    });

    it("lights the same path through the selected Feature folded or raw, and reads both requests on it", async () => {
      const { built, state, folds, orders } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, { member: A, feature: orders.featureId }, state, folds)} />);

      const lit = () => [...document.querySelectorAll("g[data-flow-arrow][data-emphasis='lit']")].map((arrow) => arrow.getAttribute("data-arrow-kind")).sort();
      expect(lit()).toEqual(["call", "connection", "hand-over"]);
      const calledBy = document.querySelector<HTMLElement>("[data-called-by]")!;
      expect(calledBy.textContent).toContain("src/cart.ts:7");
      expect(calledBy.textContent).toContain("src/cart.ts:9");
      screen.getByRole("button", { name: "Show raw API-call arrows" }).click();
      await waitFor(() => expect(document.querySelector("[data-call-folds='raw']")).not.toBeNull());
      expect(lit()).toEqual(["call", "connection", "hand-over"]);
    });

    // Review of PR #208, finding 6: nothing says a request is drawn as the Connection while the raw arrows are drawn.
    it("says how each request is drawn on the map the reader sees, folded or raw", async () => {
      const { built, state, post, remove } = folded();
      // Both requests cited, so the raw view brings back one arrow for the pair, not one per request.
      const folds = [{ call: 0, connectionId: C1, covered: { ...built.calls[0]!, evidence: [post, remove] } }];
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);

      const listed = () => document.querySelector<HTMLElement>("[data-calls] li")!;
      const summary = () => document.querySelector<HTMLElement>("[data-folded-calls] summary")!;
      const sentence = "Check out in web calls POST /api/orders, DELETE /api/orders, served by Create an order in api.";
      expect(callArrows()).toHaveLength(0);
      expect(listed().getAttribute("aria-label")).toBe(`${sentence} Drawn on the map as the Connection that cites all 2.`);
      expect(summary().textContent).toBe("Drawn for 2 API call requests it cites");

      screen.getByRole("button", { name: "Show raw API-call arrows" }).click();
      await waitFor(() => expect(document.querySelector("[data-call-folds='raw']")).not.toBeNull());
      expect(callArrows()).toHaveLength(1);
      expect(screen.getByText("The original API-call arrows are drawn, one for each pair of Features, beside the Connections.")).toBeTruthy();
      expect(listed().getAttribute("aria-label")).toBe(`${sentence} All 2 are cited by an approved Connection, and drawn on this map as this arrow.`);
      expect(listed().textContent).not.toContain("drawn on the map as the Connection");
      expect(summary().textContent).toBe("Cites 2 API call requests, drawn on this map as their calls' arrows");
    });

    it("says in the raw view that a partly cited call draws every request as its arrow", async () => {
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);
      screen.getByRole("button", { name: "Show raw API-call arrows" }).click();
      await waitFor(() => expect(document.querySelector("[data-call-folds='raw']")).not.toBeNull());
      expect(document.querySelector("[data-calls] li")!.getAttribute("aria-label")).toBe(
        "Check out in web calls POST /api/orders, DELETE /api/orders, served by Create an order in api. 1 of its 2 requests is cited by an approved Connection; all are drawn on this map as this arrow.",
      );
      expect(document.querySelector("[data-folded-calls] summary")!.textContent).toBe("Cites 1 API call request, drawn on this map as its call's arrow");
    });

    // Verification of PR #208, finding 3: the first fold does not remount the review under the map.
    it("keeps an open approval confirmation, and the approval's outcome, when the map's first fold appears", async () => {
      const { built, state, folds } = folded();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/relationship-discovery/decision")) {
          return Response.json({ approved: true, revision: `sha256:${"b".repeat(32)}`, connectionIds: [C1] });
        }
        if (url.includes("/relationship-discovery")) return Response.json({ run: init?.method && init.method !== "GET" ? null : discoveryRun("ws1") });
        return Response.json({ agents: [] });
      }));
      const user = userEvent.setup();
      const before: WorkspaceMapState = { ...state, revision: "none" };
      const { rerender } = render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, before)} />);
      const list = await screen.findByRole("list", { name: "Discovered candidates" });
      await user.click(within(list).getAllByRole("checkbox")[0]!);
      await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
      expect(screen.getByRole("alertdialog", { name: "Approve 1 Connection?" })).toBeInTheDocument();

      // A refresh lands while the confirmation is open, and with it the map's first fold.
      const folding = (revision: string) => viewOf(built, undefined, { ...state, revision }, folds);
      rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={folding("none")} />);
      expect(document.querySelector("[data-call-folds='folded']")).not.toBeNull();
      const dialog = screen.getByRole("alertdialog", { name: "Approve 1 Connection?" });

      await user.click(within(dialog).getByRole("button", { name: "Approve 1 Connection" }));
      expect(await screen.findByText("1 Connection added to the Workspace map.")).toBeInTheDocument();
      rerender(<WorkspaceFeatureMap workspace={WORKSPACE} view={folding(`sha256:${"b".repeat(32)}`)} />);
      expect(screen.getByText("1 Connection added to the Workspace map.")).toBeInTheDocument();
    });

    it("says that hiding Connections hides the requests folded into them, and how to draw them as calls (COD-303)", async () => {
      const user = userEvent.setup();
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);
      await user.click(screen.getByRole("button", { name: "Connections", pressed: true }));
      const status = document.querySelector("[data-map-filter-status]")!;
      expect(status.textContent).toContain("1 API call request drawn as a Connection is hidden with them");
      // Drawn raw, the request is its call's arrow again, so nothing of it is hidden with the Connections.
      await user.click(screen.getByRole("button", { name: "Show raw API-call arrows" }));
      await waitFor(() => expect(status.textContent).not.toContain("hidden with them"));
      expect(callArrows()).toHaveLength(1);
    });

    // Review finding 6 of PR #216: a caption never says a request is drawn a way the canvas now leaves out.
    it("says a folded request is not drawn while its kind is off, and names the switch that draws it again", async () => {
      const user = userEvent.setup();
      const { built, state, folds } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state, folds)} />);
      const caption = () => document.querySelector("[data-call-folds-summary]")!.textContent!;
      const note = () => document.querySelector("[data-call-folded]")!.getAttribute("aria-label")!;
      const count = () => document.querySelector("[data-visible-requests]")!.textContent;
      expect(count()).toContain("2 of 2");

      await user.click(screen.getByRole("button", { name: "API calls", pressed: true }));
      expect(count()).toContain("1 of 2");
      await user.click(screen.getByRole("button", { name: "Connections", pressed: true }));
      expect(count()).toContain("0 of 2");
      expect(caption()).toBe(
        "1 API call request is drawn as the approved Connection that cites it, and it is not drawn now: turn on “Connections”, or turn on “API calls” and show the raw arrows, to see it.",
      );
      expect(note()).toContain("The Connection is not drawn now: turn on “Connections” to see it.");
      expect(document.querySelector("[data-map-filter-status]")!.textContent).toContain(
        "turn on “Connections”, or turn on “API calls” and show the raw API-call arrows",
      );

      await user.click(screen.getByRole("button", { name: "Show raw API-call arrows" }));
      await waitFor(() => expect(caption()).toContain("but API calls are not drawn now: turn on “API calls” to see them."));
      expect(note()).toContain("API calls are not drawn now: turn on “API calls” to see this arrow.");
      // Nothing hidden: the captions read as before.
      await user.click(screen.getByRole("button", { name: "API calls", pressed: false }));
      await user.click(screen.getByRole("button", { name: "Connections", pressed: false }));
      expect(caption()).toBe("The original API-call arrows are drawn, one for each pair of Features, beside the Connections.");
      expect(note()).not.toContain("not drawn now");
    });

    it("offers no switch when nothing folds", () => {
      const { built, state } = folded();
      render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(built, undefined, state)} />);

      expect(screen.queryByRole("button", { name: "Show raw API-call arrows" })).toBeNull();
      expect(document.querySelector("[data-folded-calls]")).toBeNull();
      expect(document.querySelector("[data-calls] li")!.hasAttribute("data-call-folded")).toBe(false);
    });
  });
});
