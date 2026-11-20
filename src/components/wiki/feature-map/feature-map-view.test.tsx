import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import type { FeatureView } from "@/lib/wiki/reader/feature-view";
import { FIXTURE_CHART_ID, featureMapFixture } from "@/test/feature-map";
import { FeatureGoneNotice } from "./feature-map-notices";
import { FeatureMapUnavailable, type FeatureMapFailure } from "./feature-map-unavailable";
import { FeatureMapView } from "./feature-map-view";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/features", useRouter: () => router }));

const { map, domains, pages, features } = featureMapFixture();

const owner = {
  id: pages.chartOwner,
  title: "Planning run user states",
  url: `/wiki/planning-run-user-states--${pages.chartOwner}`,
};
const model = {
  id: FIXTURE_CHART_ID,
  task: "Plan and generate new Pages",
  actor: "Maintainer in the web app",
  states: [{}, {}, {}],
  transitions: [{}, {}],
} as unknown as StateChartModel;

/** "Plan the next batch" as the reader layer resolves it against a wiki that lost one Page. */
const planView: FeatureView = {
  feature: features.plan,
  domains: [
    map.featureDomains.find((d) => d.domainId === domains.growing)!,
    map.featureDomains.find((d) => d.domainId === domains.planning)!,
  ],
  pages: [
    {
      state: "linked",
      page: { id: pages.plan, title: "Outline pipeline", url: `/wiki/outline-pipeline--${pages.plan}` },
    },
    { state: "missing", pageId: pages.deleted },
    { state: "pending", description: "A Page on the review queue." },
  ],
  charts: [
    { state: "linked", owner, model },
    { state: "pending", description: "A chart for the review step." },
  ],
};

beforeAll(() => {
  // jsdom implements neither; the view only asks for them once a Feature is selected.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

const href = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("href");

describe("the Feature map with nothing selected", () => {
  it("shows the top-level Feature domains with their Features, and the Features in none", () => {
    render(<FeatureMapView map={map} open={[]} selected={null} />);

    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Growing the wiki",
      "Reading",
      "Not in a Feature domain",
    ]);
    expect(href(/Regenerate a Page/)).toBe(
      `/wiki/features/regenerate-a-page--${features.regenerate.featureId}`,
    );
    expect(screen.getByRole("link", { name: /Check freshness from a terminal/ })).toBeTruthy();
    expect(screen.getByText("An app that documents a codebase.")).toBeTruthy();
    expect(screen.getByText("Every route under src/app.")).toBeTruthy();
    expect(screen.getByText("Whether the organize dialog is a Feature.")).toBeTruthy();
  });

  it("keeps a nested Feature domain closed until the URL opens it", () => {
    render(<FeatureMapView map={map} open={[]} selected={null} />);

    const planning = screen.getByRole("link", { name: /Planning/ });
    expect(planning.getAttribute("aria-expanded")).toBe("false");
    expect(planning.getAttribute("href")).toBe(`/wiki/features?open=${domains.planning}`);
    expect(screen.queryByRole("link", { name: /Build the initial wiki/ })).toBeNull();
  });

  it("opens a nested Feature domain the URL names, and offers the URL that closes it", () => {
    render(<FeatureMapView map={map} open={[domains.planning]} selected={null} />);

    const planning = screen.getByRole("link", { name: /^Planning/ });
    expect(planning.getAttribute("aria-expanded")).toBe("true");
    expect(planning.getAttribute("href")).toBe("/wiki/features");
    // A Feature link keeps what is open, so selecting does not fold the map.
    expect(href(/Build the initial wiki/)).toBe(
      `/wiki/features/build-the-initial-wiki--${features.build.featureId}?open=${domains.planning}`,
    );
  });

  it("ignores an open Feature domain the map does not hold", () => {
    render(<FeatureMapView map={map} open={[features.read.featureId as never]} selected={null} />);
    expect(href(/^Planning/)).toBe(`/wiki/features?open=${domains.planning}`);
  });

  it("keeps a top-level Feature domain out of the URL: it is always open", () => {
    render(<FeatureMapView map={map} open={[domains.growing, domains.reading]} selected={null} />);
    expect(href(/^Planning/)).toBe(`/wiki/features?open=${domains.planning}`);
    expect(href(/Read a Page/)).toBe(`/wiki/features/read-a-page--${features.read.featureId}`);
  });

  it("marks a Feature that links a State chart", () => {
    render(<FeatureMapView map={map} open={[domains.planning]} selected={null} />);
    expect(screen.getByRole("link", { name: /Build the initial wiki/ }).textContent).toContain(
      "State chart",
    );
    expect(screen.getByRole("link", { name: /Regenerate a Page/ }).textContent).not.toContain(
      "State chart",
    );
    // The row says so apart from its words, since a Feature's name may hold them.
    expect(screen.getByRole("link", { name: /Build the initial wiki/ }).hasAttribute("data-links-state-chart")).toBe(true);
    expect(screen.getByRole("link", { name: /Regenerate a Page/ }).hasAttribute("data-links-state-chart")).toBe(false);
  });
});

describe("a Feature read on the map", () => {
  function renderSelected() {
    render(<FeatureMapView map={map} open={[]} selected={planView} />);
    return within(screen.getByRole("article", { name: "Plan the next batch" }));
  }

  it("opens the Feature domains around it, whatever the URL keeps open", () => {
    renderSelected();
    expect(screen.getByRole("link", { name: /^Planning/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("link", { name: /Build the initial wiki/ })).toBeTruthy();
  });

  it("shows the goal, the actor, the outcome, the boundary and the Feature domain", () => {
    const detail = renderSelected();
    for (const text of [
      "Goal of Plan the next batch.",
      "A maintainer",
      "Outcome of Plan the next batch.",
      "Boundary of Plan the next batch.",
      "Growing the wiki › Planning",
    ]) {
      expect(detail.getByText(text)).toBeTruthy();
    }
  });

  it("links a Page and a State chart with the Feature as return context", () => {
    const detail = renderSelected();
    expect(detail.getByRole("link", { name: "Outline pipeline" }).getAttribute("href")).toBe(
      `/wiki/outline-pipeline--${pages.plan}?feature=${features.plan.featureId}`,
    );
    expect(
      detail.getByRole("link", { name: "Plan and generate new Pages" }).getAttribute("href"),
    ).toBe(`${owner.url}/chart/${FIXTURE_CHART_ID}?feature=${features.plan.featureId}`);
    expect(detail.getByText(/3 states, 2 transitions/)).toBeTruthy();
  });

  it("shows a deleted Page as missing, with no link to it", () => {
    const detail = renderSelected();
    expect(detail.getByText(pages.deleted)).toBeTruthy();
    expect(detail.getByText(/is not in this wiki any more/)).toBeTruthy();
    const hrefs = detail.getAllByRole("link").map((link) => link.getAttribute("href") ?? "");
    expect(hrefs.some((link) => link.includes(pages.deleted))).toBe(false);
  });

  it("shows the description of a pending Page and of a pending State chart", () => {
    const detail = renderSelected();
    expect(detail.getByText("A Page on the review queue.")).toBeTruthy();
    expect(detail.getByText("A chart for the review step.")).toBeTruthy();
  });

  it("says an uncaptured piece of Map evidence is not captured, and never calls it Fresh", () => {
    const detail = renderSelected();
    expect(detail.getByText("src/plan.ts # runBatch")).toBeTruthy();
    expect(detail.getByText("Not captured")).toBeTruthy();
    expect(detail.queryByText(/fresh/i)).toBeNull();
  });

  it("says when Map evidence was captured, against which commit, and that the tree had changes", () => {
    const detail = renderSelected();
    const time = detail.getByText("2026-11-01 08:00 UTC");
    expect(time.getAttribute("datetime")).toBe("2026-11-01T08:00:00.000Z");
    expect(time.parentElement?.textContent).toBe(
      "Captured 2026-11-01 08:00 UTC at commit 0123456789ab, over uncommitted changes",
    );
  });

  it("opens the source a piece of Map evidence names, in the window a Citation opens", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/api/source")
        ? Response.json({
            path: "src/plan.ts",
            body: "export function runBatch() {}",
            startLine: 1,
            endLine: 1,
            totalLines: 1,
            truncated: false,
            editorUri: "vscode://file/src/plan.ts",
            linesHtml: null,
            citedBy: [],
          })
        : Response.json({ run: null }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const detail = renderSelected();

    await userEvent.click(detail.getByRole("button", { name: "Open the source of src/plan.ts # runBatch" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("src/plan.ts")).toBeTruthy();
    expect(within(dialog).getByText("runBatch")).toBeTruthy();
    const source = fetchMock.mock.calls.map(([input]) => String(input)).find((url) => url.includes("/api/source"))!;
    expect(source).toContain("path=src%2Fplan.ts");
    expect(source).toContain("symbol=runBatch");
  });

  it("says what a pending link is waiting for", () => {
    const detail = renderSelected();
    expect(detail.getByText("Waiting for a Page:")).toBeTruthy();
    expect(detail.getByText("Waiting for a State chart:")).toBeTruthy();
    // A chart the Feature waits for can be written into a Page it links.
    expect(detail.getByRole("button", { name: "Add this chart to a Page" })).toBeTruthy();
  });

  it("shows a binding that failed on its Feature, and retries it from there", async () => {
    const failed: FailedBinding = {
      id: "binding-1",
      featureId: features.plan.featureId,
      slug: "review-queue",
      linkPage: true,
      projectId: null,
      code: "map-changed",
      message: "The Feature map changed since this run started.",
      failedAt: "2026-11-18T09:00:00.000Z",
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST" && String(input).endsWith("/api/feature-map/bind")
        ? Response.json({ state: "bound" })
        : Response.json({ run: null }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<FeatureMapView map={map} open={[]} selected={planView} failedBindings={[failed]} />);
    const detail = within(screen.getByRole("article", { name: "Plan the next batch" }));

    expect(detail.getByText("A Page was published and is not linked to this Feature")).toBeTruthy();
    expect(detail.getByText("review-queue")).toBeTruthy();
    expect(detail.getByText(/The Feature map changed since this run started\./)).toBeTruthy();

    await userEvent.click(detail.getByRole("button", { name: "Retry binding" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const bind = fetchMock.mock.calls.find(([input, init]) => init?.method === "POST" && String(input).endsWith("/bind"))!;
    expect(JSON.parse(String(bind[1]?.body))).toEqual({ id: "binding-1" });
  });

  it("shows no binding notice on a Feature whose bindings held", () => {
    const detail = renderSelected();
    expect(detail.queryByRole("button", { name: "Retry binding" })).toBeNull();
  });

  it("closes to the map, and closes with the Feature domain that holds it", () => {
    const detail = renderSelected();
    expect(
      detail.getByRole("link", { name: "Close Plan the next batch" }).getAttribute("href"),
    ).toBe(`/wiki/features?open=${domains.planning}`);
    // Closing "Planning" would hide the selected Feature, so its link drops the selection.
    expect(href(/^Planning/)).toBe("/wiki/features");
  });

  it("gives the reason where a State chart does not apply or was not judged", () => {
    const view = (feature: FeatureView["feature"]): FeatureView => ({
      feature,
      domains: [],
      pages: [],
      charts: [],
    });
    render(<FeatureMapView map={map} open={[]} selected={view(features.read)} />);
    expect(screen.getByText("There is nothing to wait for.")).toBeTruthy();
    expect(screen.getByText(/No State chart suits this Feature/)).toBeTruthy();
    cleanup();

    render(<FeatureMapView map={map} open={[]} selected={view(features.regenerate)} />);
    expect(screen.getByText("Its steps were not examined.")).toBeTruthy();
    expect(screen.getByText(/Nobody has judged yet/)).toBeTruthy();
  });

  it("reads a Feature with no Page", () => {
    render(
      <FeatureMapView
        map={map}
        open={[]}
        selected={{ feature: features.stray, domains: [], pages: [], charts: [] }}
      />,
    );
    const detail = within(screen.getByRole("article", { name: "Check freshness from a terminal" }));
    expect(detail.getByText("No Page explains this Feature yet.")).toBeTruthy();
    expect(detail.getByText("Not in a Feature domain.")).toBeTruthy();
  });
});

describe("the action that grows the map", () => {
  it("sits below the map, so a run and its result are seen from the Feature map", () => {
    render(
      <FeatureMapView map={map} open={[]} selected={null} generate={<p>Discover Features here</p>} />,
    );
    expect(within(screen.getByRole("region", { name: "Feature map" })).getByText("Discover Features here")).toBeTruthy();
  });
});

describe("a Feature id the map does not hold", () => {
  it("says the Feature moved or was removed and names the id, above the whole map", () => {
    render(
      <FeatureMapView
        map={map}
        open={[]}
        selected={null}
        notice={<FeatureGoneNotice featureId="01M7GY2WATNX0BQY4JGB736BC8" />}
      />,
    );
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("This Feature moved or was removed");
    expect(notice.textContent).toContain("01M7GY2WATNX0BQY4JGB736BC8");
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.getByRole("link", { name: /Read a Page/ })).toBeTruthy();
  });
});

describe("a Feature map that cannot be read", () => {
  const path = "/repo/.codewiki/feature-map.json";
  const failures: [FeatureMapFailure, RegExp][] = [
    [{ path, status: "missing" }, /has no Feature map yet/],
    [{ path, status: "corrupt", problems: ["features.0.name: must not be blank"] }, /is damaged/],
    [{ path, status: "unsupported-version", found: 2, supported: 1 }, /needs another CodeWiki version/],
    [{ path, status: "unreadable", reason: "EACCES: permission denied" }, /could not be read/],
  ];

  it("gives each outcome of the loader a title of its own", () => {
    const titles = failures.map(([failure, title]) => {
      render(<FeatureMapUnavailable failure={failure} fileLabel=".codewiki/feature-map.json" />);
      const heading = screen.getByRole("heading", { level: 1 });
      expect(heading.textContent).toMatch(title);
      expect(screen.getByText(".codewiki/feature-map.json")).toBeTruthy();
      // Reading and search stay reachable from every one of them.
      expect(screen.getByRole("link", { name: "Coverage" })).toBeTruthy();
      cleanup();
      return heading.textContent;
    });
    expect(new Set(titles).size).toBe(failures.length);
  });

  it("only calls a wiki with no file a wiki with no Feature map", () => {
    for (const [failure] of failures.slice(1)) {
      render(<FeatureMapUnavailable failure={failure} fileLabel=".codewiki/feature-map.json" />);
      expect(screen.queryByText(/no Feature map/i)).toBeNull();
      cleanup();
    }
  });

  it("offers generation on a wiki with no map, and on no map it cannot read", () => {
    for (const [failure] of failures) {
      render(
        <FeatureMapUnavailable
          failure={failure}
          fileLabel="f"
          generate={<button type="button">Generate the Feature map</button>}
        />,
      );
      // A damaged, newer or unreadable file may hold a map: nothing offers to write over it.
      expect(Boolean(screen.queryByRole("button", { name: "Generate the Feature map" }))).toBe(
        failure.status === "missing",
      );
      cleanup();
    }
  });

  it("lists what is wrong with a damaged map, and the versions of one it cannot read", () => {
    render(<FeatureMapUnavailable failure={failures[1][0]} fileLabel="f" />);
    expect(screen.getByText("features.0.name: must not be blank")).toBeTruthy();
    cleanup();

    render(<FeatureMapUnavailable failure={failures[2][0]} fileLabel="f" />);
    expect(screen.getByText(/schema version 2, and this CodeWiki reads\s+version 1/)).toBeTruthy();
    cleanup();

    render(<FeatureMapUnavailable failure={failures[3][0]} fileLabel="f" />);
    expect(screen.getByText("EACCES: permission denied")).toBeTruthy();
  });
});
