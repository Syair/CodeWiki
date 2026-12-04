import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { FlowLayout } from "@/lib/util/flow-layout";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureUrl } from "@/lib/wiki/placement/reader-url";
import { workspaceMapWikiUrl } from "@/lib/wiki/workspace/map-url";
import type { WorkspaceMapView } from "@/lib/wiki/workspace/workspace-map-read";
import type { ExternalsState } from "@/lib/wiki/workspace/workspace-map-store";
import {
  aloneNodeId,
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

afterEach(cleanup);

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

/** The view as the server hands it over, with a layout that gives every box a place. */
function viewOf(
  built: ReturnType<typeof workspaceMapModel>,
  place = { member: null, feature: null } as Parameters<typeof workspaceMapStop>[1],
  externals: ExternalsState = { status: "ok", externals: [], revision: "none" },
): WorkspaceMapView {
  const flow = workspaceOverview(built, externals.status === "ok" ? externals.externals : []);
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
    arrows: Object.fromEntries(flow.arrows.map((arrow) => [arrow.id, { points: [{ x: 0, y: 0 }, { x: 50, y: 0 }], label: null }])),
  };
  const { selection, missing } = workspaceMapStop(built, place);
  return { laid: { flow, layout, labels: {} }, selection, missing, gaps: built.gaps, callGaps: built.callGaps, externals };
}

describe("WorkspaceFeatureMap", () => {
  it("draws every member's Features as boxes that select them, with a hand-over across members dashed and said in words", () => {
    const { model, session, logIn } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model)} />);

    const web = within(screen.getByRole("list", { name: "Features of web that hand over" }));
    expect(web.getByRole("link", { name: "Log in" }).getAttribute("href")).toBe(
      workspaceMapWikiUrl("ws1", { member: W, feature: logIn.featureId }),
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
      workspaceMapWikiUrl("ws1", { member: A, feature: session.featureId }),
    );
  });

  it("puts a member's Features with no hand-over in one +N box that leads to their list", () => {
    const { model, health } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model)} />);

    const box = document.querySelector<HTMLAnchorElement>("[data-alone-box='api']")!;
    expect(box.textContent).toBe("+1with no hand-over");
    const list = document.getElementById(box.getAttribute("href")!.slice(1))!;
    expect(within(list).getByRole("link", { name: health.name }).getAttribute("href")).toBe(
      workspaceMapWikiUrl("ws1", { member: A, feature: health.featureId }),
    );
  });

  it("lights the whole path through a selected Feature across members, and reads it beside the map", () => {
    const { model, session, logIn, browse, refresh } = shop();
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={viewOf(model, { member: A, feature: session.featureId })} />);

    const box = screen.getByRole("link", { name: /Issue a session/, current: true });
    // A selected box closes the selection, as the member's own overview does.
    expect(box.getAttribute("href")).toBe(workspaceMapWikiUrl("ws1"));
    const emphasis = (name: string) => document.querySelector(`[data-feature-box='${name}']`)!.getAttribute("data-emphasis");
    expect([browse.name, logIn.name, refresh.name].map(emphasis)).toEqual(["lit", "lit", "lit"]);
    expect(document.querySelector("[data-alone-box='api']")!.className).toContain("text-muted-foreground");

    const detail = within(document.querySelector<HTMLElement>("[data-selected-feature]")!);
    expect(detail.getByText("Feature of api · Auth")).toBeTruthy();
    expect(document.querySelector("[data-reached-from]")!.textContent).toBe("Log in in web");
    expect(document.querySelector("[data-goes-to]")!.textContent).toBe(refresh.name);
    expect(detail.getByRole("link", { name: "Close" }).getAttribute("href")).toBe(workspaceMapWikiUrl("ws1"));
    expect(detail.getByRole("link", { name: /Open in api.s Feature map/ }).getAttribute("href")).toBe(featureUrl(A, session));

    const crumbs = within(screen.getByRole("navigation", { name: "Levels of the Workspace map" }));
    expect(crumbs.getByRole("link", { name: "Shop" }).getAttribute("href")).toBe("/wiki/workspace?w=ws1");
    expect(crumbs.getByRole("link", { name: "Feature map" }).getAttribute("href")).toBe(workspaceMapWikiUrl("ws1"));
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
      workspaceMapWikiUrl("ws1", { member: W, feature: checkout.featureId }),
    );
  });

  it("draws each External as its own box outside every frame, which a screen reader hears and which leads to its entry", () => {
    const { model } = shop();
    const externals: ExternalsState = {
      status: "ok",
      revision: "sha256:0123",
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
    const entry = document.getElementById(box.getAttribute("href")!.slice(1))!;
    expect(entry.getAttribute("data-external")).toBe("n8n:order-sync");
    expect(entry.textContent).toContain("Pulls orders every hour.");
    expect(within(entry).getByRole("button", { name: "Edit Order sync" })).toBeTruthy();
    expect(within(entry).getByRole("button", { name: "Remove Order sync" })).toBeTruthy();
  });

  it("reports a workspace-map.json it cannot use, offers no change, and still draws the members", () => {
    const { model } = shop();
    const externals: ExternalsState = {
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
});
