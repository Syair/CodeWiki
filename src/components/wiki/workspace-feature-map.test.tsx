import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { FlowLayout } from "@/lib/util/flow-layout";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureUrl } from "@/lib/wiki/placement/reader-url";
import { workspaceMapWikiUrl } from "@/lib/wiki/workspace/map-url";
import type { WorkspaceMapView } from "@/lib/wiki/workspace/workspace-map-read";
import {
  workspaceLevel,
  workspaceMapModel,
  workspaceMapStop,
  type MapMember,
} from "@/lib/wiki/workspace/workspace-map";
import { testFeature, testMap } from "@/test/feature-map";
import { WorkspaceFeatureMap } from "./workspace-feature-map";

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace/map", useRouter: () => ({}) }));

afterEach(cleanup);

const W = newFeatureId() as string as ProjectId;
const A = newFeatureId() as string as ProjectId;
const WORKSPACE = { id: "ws1", name: "Shop" };

/** `web`'s "Log in" hands over to `api`'s "Issue a session"; `worker` is not on the map. */
function model() {
  const [account, auth] = [newFeatureDomainId(), newFeatureDomainId()];
  const session = testFeature("Issue a session", { domainId: auth });
  const logIn = testFeature("Log in", { domainId: account });
  logIn.handsOverTo = [{ projectId: A, featureId: session.featureId, unverified: true }];
  const members: MapMember[] = [
    {
      identity: "/web",
      name: "web",
      projectId: W,
      note: null,
      map: testMap([logIn], [{ domainId: account, name: "Account", parentDomainId: null }]),
    },
    {
      identity: "/api",
      name: "api",
      projectId: A,
      note: null,
      map: testMap([session], [{ domainId: auth, name: "Auth", parentDomainId: null }]),
    },
    { identity: "/worker", name: "worker", projectId: null, map: null, note: "Its wiki has no Project id." },
  ];
  return { model: workspaceMapModel(members), account, auth, session, logIn };
}

/** A layout that places every box it is given; the view only needs each one to have a place. */
function layout(boxes: readonly string[], arrows: readonly string[]): FlowLayout {
  return {
    width: 600,
    height: 400,
    boxes: Object.fromEntries(boxes.map((id, index) => [id, { x: index * 10, y: 0, width: 100, height: 40 }])),
    arrows: Object.fromEntries(
      arrows.map((id) => [id, { points: [{ x: 0, y: 0 }, { x: 50, y: 0 }], label: { x: 0, y: 0, width: 60, height: 18 } }]),
    ),
  };
}

describe("WorkspaceFeatureMap", () => {
  it("frames each member's Feature domains as links down a level, and lists the hand-overs between members", () => {
    const { model: built, account, session, logIn } = model();
    const flow = workspaceLevel(built);
    const ids = flow.frames.flatMap((frame) => [
      `frame:${frame.identity}`,
      ...(frame.domains.length ? frame.domains.map((domain) => domain.id) : [`note:${frame.identity}`]),
    ]);
    const view: WorkspaceMapView = {
      level: "workspace",
      missing: null,
      laid: { flow, layout: layout(ids, flow.arrows.map((arrow) => arrow.id)), labels: {} },
      gaps: [],
    };
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={view} />);

    const web = within(screen.getByRole("list", { name: "Feature domains of web" }));
    expect(web.getByRole("link", { name: /Account.*1 Feature/ }).getAttribute("href")).toBe(
      workspaceMapWikiUrl("ws1", { member: W, domain: account }),
    );
    expect(document.querySelector("[data-member-note]")!.textContent).toBe("Its wiki has no Project id.");
    expect(document.querySelector("g[data-flow-arrow]")!.getAttribute("data-across-members")).toBe("true");

    const across = document.querySelector("[data-across-hand-overs]")!;
    expect(across.textContent).toBe("Done with Log in in web, the user goes on to Issue a session in api.not verified");
    expect(within(across as HTMLElement).getByRole("link", { name: "Issue a session" }).getAttribute("href")).toBe(
      workspaceMapWikiUrl("ws1", { member: A, feature: session.featureId }),
    );
    expect(within(across as HTMLElement).getByRole("link", { name: logIn.name })).toBeTruthy();
    // Where the reader stands is the last crumb, and no link.
    const crumbs = within(screen.getByRole("navigation", { name: "Levels of the Workspace map" }));
    expect(crumbs.getByRole("link", { name: "Shop" }).getAttribute("href")).toBe("/wiki/workspace?w=ws1");
    expect(crumbs.queryByRole("link", { name: "Feature map" })).toBeNull();
  });

  it("opens a selected Feature beside its Feature domain, with its hand-overs across members and its own project", () => {
    const { model: built, auth, session, logIn } = model();
    const stop = workspaceMapStop(built, { member: A, domain: null, feature: session.featureId });
    if (stop.level !== "domain") throw new Error(stop.level);
    const flow = stop.domain;
    const view: WorkspaceMapView = {
      level: "domain",
      laid: {
        flow,
        layout: layout([...flow.features.map((box) => box.id), ...flow.others.map((box) => box.id)], flow.arrows.map((arrow) => arrow.id)),
        labels: Object.fromEntries(flow.arrows.map((arrow) => [arrow.id, "Log in"])),
      },
      selection: stop.selection,
    };
    render(<WorkspaceFeatureMap workspace={WORKSPACE} view={view} />);

    const box = screen.getByRole("link", { name: "Issue a session", current: true });
    // A selected box closes the selection, as the member's own map does.
    expect(box.getAttribute("href")).toBe(workspaceMapWikiUrl("ws1", { member: A, domain: auth }));
    const edge = screen.getByRole("list", { name: "Other Feature domains it hands over with" });
    expect(within(edge).getByRole("link", { name: /Account.*in web/ })).toBeTruthy();

    const detail = within(document.querySelector("[data-selected-feature]") as HTMLElement);
    expect(detail.getByRole("heading", { name: "Issue a session" })).toBeTruthy();
    expect(document.querySelector("[data-reached-from]")!.textContent).toBe("Log in in web");
    expect(detail.getByRole("link", { name: logIn.name }).getAttribute("href")).toBe(
      workspaceMapWikiUrl("ws1", { member: W, feature: logIn.featureId }),
    );
    expect(detail.getByRole("link", { name: "Close" }).getAttribute("href")).toBe(workspaceMapWikiUrl("ws1", { member: A, domain: auth }));
    expect(detail.getByRole("link", { name: /Open in api.s Feature map/ }).getAttribute("href")).toBe(featureUrl(A, session));

    const crumbs = within(screen.getByRole("navigation", { name: "Levels of the Workspace map" }));
    expect(crumbs.getByRole("link", { name: "Auth" }).getAttribute("href")).toBe(workspaceMapWikiUrl("ws1", { member: A, domain: auth }));
    expect(crumbs.getByText("Issue a session").getAttribute("aria-current")).toBe("location");
  });

  it("says what a URL named that the map does not hold, over the first level", () => {
    const { model: built } = model();
    const flow = workspaceLevel(built);
    render(
      <WorkspaceFeatureMap
        workspace={WORKSPACE}
        view={{ level: "workspace", missing: "web's Feature map does not hold that Feature now.", laid: { flow, layout: layout([], []), labels: {} }, gaps: [] }}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      "web's Feature map does not hold that Feature now. The first level is open instead.",
    );
  });
});
