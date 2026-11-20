import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FeatureDomainId } from "@/lib/wiki/feature-map/id";
import type { DomainKey } from "@/lib/wiki/feature-map/layers";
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

const domainOf = (id: string) => map.featureDomains.find((d) => d.domainId === id)!;

/** "Plan the next batch" as the reader layer resolves it against a wiki that lost one Page. */
const planView: FeatureView = {
  feature: features.plan,
  domains: [domainOf(domains.growing), domainOf(domains.planning)],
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
  related: [
    {
      feature: features.build,
      domains: [domainOf(domains.growing), domainOf(domains.planning)],
      reasons: [
        { kind: "state-chart", chartId: FIXTURE_CHART_ID, owner, task: model.task },
        {
          kind: "page",
          pageId: pages.plan,
          page: { id: pages.plan, title: "Outline pipeline", url: `/wiki/outline-pipeline--${pages.plan}` },
        },
        { kind: "page", pageId: pages.deleted, page: null },
        { kind: "source-file", path: "src/plan.ts" },
        { kind: "source-file", path: "src/lib/outline.ts" },
      ],
    },
  ],
};

/** A Feature with nothing resolved: no Page, no State chart, no related Feature. */
const bare = (feature: FeatureView["feature"]): FeatureView => ({
  feature,
  domains: [],
  pages: [],
  charts: [],
  related: [],
});

const opened = (domain: DomainKey) => ({ domain, list: false, open: [] });
const list = (open: FeatureDomainId[] = []) => ({ domain: null, list: true, open });

beforeAll(() => {
  // jsdom implements neither; the view only asks for them below the first layer.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

const href = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("href");
const hrefs = (links: HTMLElement[]) => links.map((link) => link.getAttribute("href"));
const drawnLines = () => document.querySelectorAll("[data-map-lines] path").length;
const crumbs = () => within(screen.getByRole("navigation", { name: "Layers of the Feature map" }));

describe("the first layer of the drawn map", () => {
  it("shows the top-level Feature domains, a place for the Features of none, and no Feature", () => {
    render(<FeatureMapView map={map} selected={null} />);

    const nodes = within(screen.getByRole("list", { name: "Feature domains" })).getAllByRole("link");
    expect(hrefs(nodes)).toEqual([
      `/wiki/features?domain=${domains.growing}`,
      `/wiki/features?domain=${domains.reading}`,
      "/wiki/features?domain=none",
    ]);
    expect(nodes.map((node) => node.textContent)).toEqual([
      expect.stringContaining("Growing the wiki"),
      expect.stringContaining("Reading"),
      expect.stringContaining("Not in a Feature domain"),
    ]);
    // No Feature and no nested Feature domain: both are a layer further down.
    expect(document.querySelector("a[href*='/wiki/features/']")).toBeNull();
    expect(screen.queryByText("Planning")).toBeNull();
    expect(screen.getByText("An app that documents a codebase.")).toBeTruthy();
    expect(screen.getByText("Every route under src/app.")).toBeTruthy();
    expect(screen.getByText("Whether the organize dialog is a Feature.")).toBeTruthy();
  });

  it("gives a Feature domain its Features at any depth, and how many link a State chart", () => {
    render(<FeatureMapView map={map} selected={null} />);

    const growing = screen.getByRole("link", { name: /^Growing the wiki/ });
    expect(growing.textContent).toContain("3 Features");
    expect(growing.textContent).toContain("2with a State chart");
    expect(growing.hasAttribute("data-has-state-chart")).toBe(true);
    const reading = screen.getByRole("link", { name: /^Reading/ });
    expect(reading.textContent).toContain("1 Feature");
    expect(reading.textContent).not.toContain("State chart");
    expect(reading.hasAttribute("data-has-state-chart")).toBe(false);
  });

  it("draws one line between two Feature domains whose Features relate, and says it in words", () => {
    render(<FeatureMapView map={map} selected={null} />);

    expect(drawnLines()).toBe(1);
    expect(screen.getByRole("link", { name: /^Growing the wiki/ }).textContent).toContain(
      "Relates to: Reading (1)",
    );
    expect(screen.getByRole("link", { name: /^Reading/ }).textContent).toContain(
      "Relates to: Growing the wiki (1)",
    );
    expect(screen.getByRole("link", { name: /^Not in a Feature domain/ }).textContent).not.toContain(
      "Relates to",
    );
  });

  it("draws the same picture on every load", () => {
    const drawing = () => {
      const { container, unmount } = render(<FeatureMapView map={map} selected={null} />);
      const html = container.querySelector("[data-map-drawing]")!.outerHTML;
      unmount();
      return html;
    };

    const first = drawing();
    expect(first).toContain("--x:");
    expect(drawing()).toBe(first);
  });

  it("offers the list as its other form", () => {
    render(<FeatureMapView map={map} selected={null} />);

    const forms = within(screen.getByRole("navigation", { name: "Form of the Feature map" }));
    expect(forms.getByRole("link", { name: "Map" }).getAttribute("aria-current")).toBe("true");
    expect(forms.getByRole("link", { name: "List" }).getAttribute("href")).toBe("/wiki/features?view=list");
  });

  it("says so when the URL opens a Feature domain the map does not hold, and shows the first layer", () => {
    const unknown = features.read.featureId as never;
    render(<FeatureMapView map={map} place={opened(unknown)} selected={null} />);

    expect(screen.getByRole("status").textContent).toContain("This Feature domain is not in the map");
    expect(screen.getByRole("status").textContent).toContain(unknown);
    expect(screen.getByRole("list", { name: "Feature domains" })).toBeTruthy();
  });
});

describe("a Feature domain opened on the map", () => {
  it("shows its Features and its nested Feature domains, and no Feature of another Feature domain", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Growing the wiki");
    const nodes = within(screen.getByRole("list", { name: "Features of Growing the wiki" })).getAllByRole("link");
    expect(hrefs(nodes)).toEqual([
      `/wiki/features/regenerate-a-page--${features.regenerate.featureId}`,
      `/wiki/features?domain=${domains.planning}`,
    ]);
    // The nested Feature domain is one node: its Features are a layer further down.
    expect(nodes[1]!.textContent).toContain("Feature domain, 2 Features");
    expect(screen.queryByRole("link", { name: /^Build the initial wiki/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Check freshness from a terminal/ })).toBeNull();
  });

  it("stands a related Feature of another Feature domain at the side, under that Feature domain's name", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} />);

    const side = within(screen.getByRole("region", { name: "Related Features in other Feature domains" }));
    const outside = side.getByRole("link", { name: /^Read a Page/ });
    expect(outside.getAttribute("href")).toBe(`/wiki/features/read-a-page--${features.read.featureId}`);
    expect(outside.hasAttribute("data-outside-feature")).toBe(true);
    expect(outside.textContent).toContain("Reading");
    expect(drawnLines()).toBe(1);
    expect(screen.getByRole("link", { name: /^Regenerate a Page/ }).textContent).toContain(
      "Relates to: Read a Page (same Page)",
    );
  });

  it("names the layers above it, each a link back to its layer", () => {
    render(<FeatureMapView map={map} place={opened(domains.planning)} selected={null} />);

    expect(hrefs(crumbs().getAllByRole("link"))).toEqual([
      "/wiki/features",
      `/wiki/features?domain=${domains.growing}`,
    ]);
    expect(crumbs().getByText("Planning").getAttribute("aria-current")).toBe("page");
  });

  it("marks a Feature that links a State chart, and joins two that share one", () => {
    render(<FeatureMapView map={map} place={opened(domains.planning)} selected={null} />);

    const build = screen.getByRole("link", { name: /^Build the initial wiki/ });
    // The node says so apart from its words, since a Feature's name may hold them.
    expect(build.hasAttribute("data-links-state-chart")).toBe(true);
    expect(build.querySelector("[data-chart-mark='linked']")?.textContent).toBe("State chart");
    expect(build.textContent).toContain("Relates to: Plan the next batch (same State chart)");
    expect(drawnLines()).toBe(1);
  });

  it("leaves a Feature that links no State chart unmarked", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} />);

    const regenerate = screen.getByRole("link", { name: /^Regenerate a Page/ });
    expect(regenerate.hasAttribute("data-links-state-chart")).toBe(false);
    expect(regenerate.querySelector("[data-chart-mark]")).toBeNull();
  });

  it("opens the Features of no Feature domain as a layer of their own", () => {
    render(<FeatureMapView map={map} place={opened("none")} selected={null} />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Not in a Feature domain");
    expect(href(/Check freshness from a terminal/)).toBe(
      `/wiki/features/check-freshness-from-a-terminal--${features.stray.featureId}`,
    );
    expect(drawnLines()).toBe(0);
  });

  it("keeps the list one click away", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} />);
    expect(href("List")).toBe("/wiki/features?view=list");
  });
});

describe("the Feature map as a list", () => {
  it("shows every top-level Feature domain with its Features, and the Features in none", () => {
    render(<FeatureMapView map={map} place={list()} selected={null} />);

    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Growing the wiki",
      "Reading",
      "Not in a Feature domain",
    ]);
    // A row leads to the Feature's layer: the same URL its node on the drawn map has.
    expect(href(/Regenerate a Page/)).toBe(
      `/wiki/features/regenerate-a-page--${features.regenerate.featureId}`,
    );
    expect(screen.getByRole("link", { name: /Check freshness from a terminal/ })).toBeTruthy();
    expect(href("Map")).toBe("/wiki/features");
  });

  it("holds the same Features as the map, once every Feature domain is open", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={null} />);

    const listed = [...document.querySelectorAll("[data-feature-list] a[href*='/wiki/features/']")].map(
      (link) => link.getAttribute("href"),
    );
    expect(listed.sort()).toEqual(
      map.features
        .map((feature) => `/wiki/features/${feature.name.toLowerCase().replaceAll(" ", "-")}--${feature.featureId}`)
        .sort(),
    );
  });

  it("keeps a nested Feature domain closed until the URL opens it", () => {
    render(<FeatureMapView map={map} place={list()} selected={null} />);

    const planning = screen.getByRole("link", { name: /Planning/ });
    expect(planning.getAttribute("aria-expanded")).toBe("false");
    expect(planning.getAttribute("href")).toBe(`/wiki/features?view=list&open=${domains.planning}`);
    expect(screen.queryByRole("link", { name: /Build the initial wiki/ })).toBeNull();
  });

  it("opens a nested Feature domain the URL names, and offers the URL that closes it", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={null} />);

    const planning = screen.getByRole("link", { name: /^Planning/ });
    expect(planning.getAttribute("aria-expanded")).toBe("true");
    expect(planning.getAttribute("href")).toBe("/wiki/features?view=list");
    expect(href(/Build the initial wiki/)).toBe(
      `/wiki/features/build-the-initial-wiki--${features.build.featureId}`,
    );
  });

  it("ignores an open Feature domain the map does not hold", () => {
    render(<FeatureMapView map={map} place={list([features.read.featureId as never])} selected={null} />);
    expect(href(/^Planning/)).toBe(`/wiki/features?view=list&open=${domains.planning}`);
  });

  it("keeps a top-level Feature domain out of the URL: it is always open", () => {
    render(<FeatureMapView map={map} place={list([domains.growing, domains.reading])} selected={null} />);
    expect(href(/^Planning/)).toBe(`/wiki/features?view=list&open=${domains.planning}`);
  });

  it("marks a Feature that links a State chart", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={null} />);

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

describe("a Feature's layer of the map", () => {
  function renderSelected() {
    render(<FeatureMapView map={map} selected={planView} />);
    return within(screen.getByRole("article", { name: "Plan the next batch" }));
  }

  it("shows the Feature alone: no other layer of the map is drawn around it", () => {
    renderSelected();

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Plan the next batch");
    expect(screen.queryByRole("list", { name: "Feature domains" })).toBeNull();
    expect(document.querySelector("[data-map-drawing]")).toBeNull();
  });

  it("is on the Feature's layer whatever layer or form the query names", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={planView} />);
    expect(screen.getByRole("article", { name: "Plan the next batch" })).toBeTruthy();
    expect(document.querySelector("[data-feature-list]")).toBeNull();
  });

  it("names the layers above it, outermost first, each a link back to its layer", () => {
    renderSelected();

    expect(crumbs().getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Feature map",
      "Growing the wiki",
      "Planning",
    ]);
    expect(hrefs(crumbs().getAllByRole("link"))).toEqual([
      "/wiki/features",
      `/wiki/features?domain=${domains.growing}`,
      `/wiki/features?domain=${domains.planning}`,
    ]);
    expect(crumbs().getByText("Plan the next batch").getAttribute("aria-current")).toBe("page");
  });

  it("shows the goal, the actor, the outcome, the boundary and the Feature domain", () => {
    const detail = renderSelected();
    expect(detail.getByText("Goal of Plan the next batch.")).toBeTruthy();
    const about = within(detail.getByRole("region", { name: "About this Feature" }));
    for (const text of [
      "A maintainer",
      "Outcome of Plan the next batch.",
      "Boundary of Plan the next batch.",
      "Growing the wiki › Planning",
    ]) {
      expect(about.getByText(text)).toBeTruthy();
    }
  });

  it("links a Page and a State chart with the Feature as return context", () => {
    const explains = within(renderSelected().getByRole("region", { name: "What explains it" }));
    expect(explains.getByRole("link", { name: "Outline pipeline" }).getAttribute("href")).toBe(
      `/wiki/outline-pipeline--${pages.plan}?feature=${features.plan.featureId}`,
    );
    expect(
      explains.getByRole("link", { name: "Plan and generate new Pages" }).getAttribute("href"),
    ).toBe(`${owner.url}/chart/${FIXTURE_CHART_ID}?feature=${features.plan.featureId}`);
    expect(explains.getByText(/3 states, 2 transitions/)).toBeTruthy();
  });

  it("shows a deleted Page as missing, with no link to it", () => {
    const detail = renderSelected();
    expect(detail.getByText(pages.deleted)).toBeTruthy();
    expect(detail.getByText(/Page .* is not in this wiki any more\./)).toBeTruthy();
    const links = detail.getAllByRole("link").map((link) => link.getAttribute("href") ?? "");
    expect(links.some((link) => link.includes(pages.deleted))).toBe(false);
  });

  it("says what a pending link is waiting for, and it is no link", () => {
    const explains = within(renderSelected().getByRole("region", { name: "What explains it" }));

    expect(explains.getByText("Waiting for a Page:")).toBeTruthy();
    expect(explains.getByText("A Page on the review queue.")).toBeTruthy();
    expect(explains.getByText("Waiting for a State chart:")).toBeTruthy();
    expect(explains.getByText("A chart for the review step.")).toBeTruthy();
    expect(explains.getAllByRole("link")).toHaveLength(2);
  });

  it("offers to write a State chart the Feature waits for into a Page it links", () => {
    const detail = renderSelected();
    expect(detail.getByRole("heading", { name: "State charts to write" })).toBeTruthy();
    expect(detail.getByRole("button", { name: "Add this chart to a Page" })).toBeTruthy();
  });

  it("names each related Feature with the reason, one sentence for each kind", () => {
    const related = within(renderSelected().getByRole("region", { name: "Related Features" }));

    const other = related.getByRole("link", { name: "Build the initial wiki" });
    expect(other.getAttribute("href")).toBe(`/wiki/features/build-the-initial-wiki--${features.build.featureId}`);
    expect(related.getByText("Growing the wiki › Planning")).toBeTruthy();
    const reasons = [...other.closest("li")!.querySelectorAll("[data-relation-kind]")];
    expect(reasons.map((reason) => reason.getAttribute("data-relation-kind"))).toEqual([
      "state-chart",
      "page",
      "source-file",
    ]);
    expect(reasons.map((reason) => reason.textContent)).toEqual([
      "Both link the State chart “Plan and generate new Pages”.",
      // The map names the same Page id on both Features; the wiki no longer holds that Page.
      "Both link the Page “Outline pipeline” and a Page that is not in this wiki any more.",
      "Both cite src/plan.ts and src/lib/outline.ts as Map evidence.",
    ]);
  });

  it("names a shared State chart by its id when the chart cannot be read", () => {
    const unreadable: FeatureView = {
      ...planView,
      related: [
        {
          ...planView.related[0]!,
          reasons: [{ kind: "state-chart", chartId: FIXTURE_CHART_ID, owner: null, task: null }],
        },
      ],
    };
    render(<FeatureMapView map={map} selected={unreadable} />);

    expect(document.querySelector("[data-relation-kind='state-chart']")!.textContent).toBe(
      `Both link the State chart “${FIXTURE_CHART_ID}”.`,
    );
  });

  it("says so when no Feature relates to it", () => {
    render(<FeatureMapView map={map} selected={bare(features.stray)} />);

    const related = within(screen.getByRole("region", { name: "Related Features" }));
    expect(related.getByText(/No other Feature shares a State chart, a Page or a source file/)).toBeTruthy();
    expect(related.queryByRole("link")).toBeNull();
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
    render(<FeatureMapView map={map} selected={planView} failedBindings={[failed]} />);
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

  it("gives the reason where a State chart suits it, does not apply or was not judged", () => {
    renderSelected();
    expect(screen.getByText(/A State chart suits this Feature\./)).toBeTruthy();
    expect(screen.getByText("It moves through screens.")).toBeTruthy();
    cleanup();

    render(<FeatureMapView map={map} selected={bare(features.read)} />);
    expect(screen.getByText("There is nothing to wait for.")).toBeTruthy();
    expect(screen.getByText(/No State chart suits this Feature/)).toBeTruthy();
    cleanup();

    render(<FeatureMapView map={map} selected={bare(features.regenerate)} />);
    expect(screen.getByText("Its steps were not examined.")).toBeTruthy();
    expect(screen.getByText(/Nobody has judged yet/)).toBeTruthy();
  });

  it("reads a Feature with no Page, and leads back to the layer of the Features of no Feature domain", () => {
    render(<FeatureMapView map={map} selected={bare(features.stray)} />);

    const detail = within(screen.getByRole("article", { name: "Check freshness from a terminal" }));
    expect(detail.getByText("No Page explains this Feature yet.")).toBeTruthy();
    expect(detail.getByText("Not in a Feature domain.")).toBeTruthy();
    expect(hrefs(crumbs().getAllByRole("link"))).toEqual(["/wiki/features", "/wiki/features?domain=none"]);
  });
});

describe("the action that grows the map", () => {
  it("sits below the first layer and below the list, so a run and its result are seen from the Feature map", () => {
    for (const place of [opened(null as never), list()]) {
      render(<FeatureMapView map={map} place={place} selected={null} generate={<p>Discover Features here</p>} />);
      expect(within(screen.getByRole("region", { name: "Feature map" })).getByText("Discover Features here")).toBeTruthy();
      cleanup();
    }
  });
});

describe("a Feature id the map does not hold", () => {
  it("says the Feature moved or was removed and names the id, above the first layer", () => {
    render(
      <FeatureMapView
        map={map}
        selected={null}
        notice={<FeatureGoneNotice featureId="01M7GY2WATNX0BQY4JGB736BC8" />}
      />,
    );
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("This Feature moved or was removed");
    expect(notice.textContent).toContain("01M7GY2WATNX0BQY4JGB736BC8");
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.getByRole("list", { name: "Feature domains" })).toBeTruthy();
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
