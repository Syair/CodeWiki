import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { newFeatureDomainId, type FeatureDomainId } from "@/lib/wiki/feature-map/id";
import { PEEK_SIZE, type DomainKey } from "@/lib/wiki/feature-map/layers";
import type { LinkState, LinkStates } from "@/lib/wiki/feature-map/link-states";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import type { FeatureView, SharedThingNames, WikiPageRef } from "@/lib/wiki/reader/feature-view-model";
import { FIXTURE_CHART_ID, featureMapFixture, testFeature, testMap } from "@/test/feature-map";
import { FeatureGoneNotice } from "./feature-map-notices";
import { FeatureMapUnavailable, type FeatureMapFailure } from "./feature-map-unavailable";
import { FeatureMapView } from "./feature-map-view";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/features", useRouter: () => router }));

// The linked Pages' own freshness comes from the sidebar's rollup, which these tests do not exercise.
vi.mock("@/lib/wiki/freshness/drift-client", () => ({ readDriftRollup: async () => ({ ok: true, data: {} }) }));

const { map, domains, pages, features } = featureMapFixture();

const owner = {
  id: pages.chartOwner,
  title: "Planning run user states",
  url: `/wiki/planning-run-user-states--${pages.chartOwner}`,
};
const outlinePage = { id: pages.plan, title: "Outline pipeline", url: `/wiki/outline-pipeline--${pages.plan}` };
const model = {
  id: FIXTURE_CHART_ID,
  task: "Plan and generate new Pages",
  actor: "Maintainer in the web app",
  states: [{}, {}, {}],
  transitions: [{}, {}],
} as unknown as StateChartModel;

/** What the wiki calls the fixture's Pages and its one chart; the deleted Page is gone. */
const names: SharedThingNames = {
  page: (pageId) =>
    (({ [pages.plan]: outlinePage, [pages.chartOwner]: owner }) as Record<string, WikiPageRef>)[pageId] ?? null,
  chartTask: (ownerPageId, chartId) =>
    ownerPageId === pages.chartOwner && chartId === FIXTURE_CHART_ID ? model.task : null,
};

const API_PROJECT = `01M7E2E${"0".repeat(18)}B`;

const domainOf = (id: string) => map.featureDomains.find((d) => d.domainId === id)!;

/** "Plan the next batch" as the reader resolves it against a wiki that lost one Page. */
const planView: FeatureView = {
  feature: features.plan,
  domains: [domainOf(domains.growing), domainOf(domains.planning)],
  pages: [
    { state: "linked", page: outlinePage },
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
        { kind: "page", pageId: pages.plan, page: outlinePage },
        { kind: "page", pageId: pages.deleted, page: null },
        { kind: "source-file", path: "src/plan.ts" },
        { kind: "source-file", path: "src/lib/outline.ts" },
      ],
    },
  ],
  handsOverTo: [
    { kind: "local", feature: features.build },
    {
      kind: "foreign",
      projectId: API_PROJECT,
      featureId: "01M7E2E000000000000000000F",
      unverified: false,
      target: { state: "live", projectName: "api", name: "Issue a session", url: `/p/${API_PROJECT}/wiki/features/x` },
    },
    {
      kind: "foreign",
      projectId: API_PROJECT,
      featureId: "01M7E2E000000000000000000G",
      unverified: true,
      target: { state: "unregistered" },
    },
  ],
  reachedFrom: [{ kind: "foreign", projectName: "web", name: "Log in", url: `/p/${API_PROJECT}/wiki/features/y` }],
};

/** A Feature with nothing resolved: no Page, no State chart, no related Feature. */
const bare = (feature: FeatureView["feature"], domainIds: string[] = []): FeatureView => ({
  feature,
  domains: domainIds.map(domainOf),
  pages: [],
  charts: [],
  related: [],
  handsOverTo: [],
  reachedFrom: [],
});

const opened = (domain: DomainKey) => ({ domain, list: false, open: [] });
const list = (open: FeatureDomainId[] = []) => ({ domain: null, list: true, open });

beforeAll(() => {
  // jsdom implements neither; the view asks for them when a level opens.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
  router.push.mockReset();
});

const href = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("href");
const hrefs = (links: Element[]) => links.map((link) => link.getAttribute("href"));
const crumbs = () => within(screen.getByRole("navigation", { name: "Levels of the Feature map" }));
const domainCards = () =>
  [...document.querySelectorAll<HTMLAnchorElement>("ol[aria-label='Feature domains'] > li > a[data-domain-key]")];
const domainCard = (key: DomainKey) => document.querySelector<HTMLAnchorElement>(`a[data-domain-key='${key}']`)!;
const featureCard = (id: string) => document.querySelector<HTMLAnchorElement>(`a[data-feature-id='${id}']`)!;

describe("the first level of the Feature map", () => {
  it("shows the top-level Feature domains as cards in the map's order, then the Features of none, and links no Feature", () => {
    render(<FeatureMapView map={map} selected={null} />);

    expect(hrefs(domainCards())).toEqual([
      `/wiki/features?domain=${domains.growing}`,
      `/wiki/features?domain=${domains.reading}`,
      "/wiki/features?domain=none",
    ]);
    expect(domainCards().map((card) => card.getAttribute("aria-expanded"))).toEqual(["false", "false", "false"]);
    // A Feature is named on its card and opened a level further down.
    expect(document.querySelector("a[href*='/wiki/features/']")).toBeNull();
    expect(document.getElementById("panel")).toBeNull();
    expect(screen.getByText("An app that documents a codebase.")).toBeTruthy();
    expect(screen.getByText("Every route under src/app.")).toBeTruthy();
    expect(screen.getByText("Whether the organize dialog is a Feature.")).toBeTruthy();
  });

  it("names every Feature of a Feature domain at any depth, and counts its relations and its State charts", () => {
    render(<FeatureMapView map={map} selected={null} />);

    const growing = domainCard(domains.growing);
    expect(growing.textContent).toContain("3 Features · 1 relation inside");
    for (const name of ["Build the initial wiki", "Plan the next batch", "Regenerate a Page"]) {
      expect(growing.textContent).toContain(name);
    }
    expect(growing.textContent).toContain("2 link a State chart");
    expect(growing.hasAttribute("data-has-state-chart")).toBe(true);
    const reading = domainCard(domains.reading);
    expect(reading.textContent).toContain("1 Feature · 0 relations inside");
    expect(reading.textContent).toContain("No State chart yet");
    expect(reading.hasAttribute("data-has-state-chart")).toBe(false);
  });

  it("names the Features with the most relations first, then every other one in small text after how many more there are", () => {
    const home = newFeatureDomainId();
    const [p1, p2] = [newPageId() as PageId, newPageId() as PageId];
    const on = (...pageIds: PageId[]) => ({
      domainId: home,
      pages: pageIds.map((pageId) => ({ state: "linked" as const, pageId })),
    });
    // Five relates to three Features, Three and Four to two each, One to one and Two to none.
    const busy = testMap(
      [
        testFeature("One", on(p2)),
        testFeature("Two", on()),
        testFeature("Three", on(p1)),
        testFeature("Four", on(p1)),
        testFeature("Five", on(p1, p2)),
      ],
      [{ domainId: home, name: "Home", parentDomainId: null }],
    );
    render(<FeatureMapView map={busy} selected={null} />);

    const text = domainCard(home).textContent!;
    const first = ["Five", "Three", "Four"].slice(0, PEEK_SIZE);
    expect(first.map((name) => text.indexOf(name))).toEqual([...first.map((name) => text.indexOf(name))].sort((a, b) => a - b));
    expect(text).toContain("Five" + "Three" + "Four");
    expect(text).toContain("+ 2 more: One · Two");
  });

  it("says in words which Feature domains each one relates to, and of what kind", () => {
    render(<FeatureMapView map={map} selected={null} />);

    // Said once to a screen reader, with how many pairs: no visually hidden piece splices into the brackets.
    expect(
      screen.getByRole("link", { name: /Related to Features in Reading \(same Page, 1 pair of Features\)$/ }),
    ).toBe(domainCard(domains.growing));
    expect(domainCard(domains.reading).textContent).toContain("Related to Features in Growing the wiki (same Page");
    expect(domainCard("none").textContent).toContain("No relation to another Feature domain");
    // What the relation preview lights under the pointer, rendered by the view.
    expect(JSON.parse(domainCard(domains.growing).dataset.related!)).toEqual([
      { id: domains.reading, kind: "domain", tag: "1 relation" },
    ]);
  });

  it("says in one line how much of the map relates, and where nothing does", () => {
    render(<FeatureMapView map={map} selected={null} />);
    expect(
      screen.getByText(/^5 Features in 3 Feature domains\. 4 of them relate to another Feature, because one hands over to another or they share a State chart, a Page or a source file; 1 relates to nothing yet\./),
    ).toBeTruthy();
    cleanup();

    const quiet = newFeatureDomainId();
    const withQuiet = testMap(
      [...map.features, testFeature("Lonely", { domainId: quiet })],
      [...map.featureDomains, { domainId: quiet, name: "Quiet", parentDomainId: null }],
    );
    render(<FeatureMapView map={withQuiet} selected={null} />);
    expect(screen.getByText(/2 relate to nothing yet, and no Feature of Quiet relates to any other\./)).toBeTruthy();
  });

  it("renders the same grid on every load", () => {
    const grid = () => {
      const { container, unmount } = render(<FeatureMapView map={map} selected={null} />);
      const html = container.querySelector("ol[aria-label='Feature domains']")!.outerHTML;
      unmount();
      return html;
    };
    expect(grid()).toBe(grid());
  });

  it("offers the list as its other form", () => {
    render(<FeatureMapView map={map} selected={null} />);

    const forms = within(screen.getByRole("navigation", { name: "Form of the Feature map" }));
    expect(forms.getByRole("link", { name: "Map" }).getAttribute("aria-current")).toBe("true");
    expect(forms.getByRole("link", { name: "List" }).getAttribute("href")).toBe("/wiki/features?view=list");
  });

  it("says so when the URL opens a Feature domain the map does not hold, and shows the first level", () => {
    const unknown = features.read.featureId as never;
    render(<FeatureMapView map={map} place={opened(unknown)} selected={null} />);

    expect(screen.getByRole("status").textContent).toContain("This Feature domain is not in the map");
    expect(screen.getByRole("status").textContent).toContain(unknown);
    expect(domainCards()).toHaveLength(3);
    expect(document.getElementById("panel")).toBeNull();
  });
});

describe("a Feature domain opened in place", () => {
  it("expands its card, and puts its panel right after it with the other cards kept as chips", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);

    const growing = domainCard(domains.growing);
    expect(growing.getAttribute("aria-expanded")).toBe("true");
    expect(growing.getAttribute("aria-controls")).toBe("panel");
    // The open card closes it: up to the first level.
    expect(growing.getAttribute("href")).toBe("/wiki/features");
    expect(growing.closest("li")!.nextElementSibling!.id).toBe("panel");
    expect(domainCard(domains.reading).getAttribute("aria-expanded")).toBe("false");
    expect(domainCards()).toHaveLength(3);
    expect(screen.getByRole("heading", { level: 2, name: "Growing the wiki" }).id).toBe("panel-title");
  });

  it("shows its own Features and its nested Feature domains as cards, and no Feature of another Feature domain among them", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);

    const cards = within(screen.getByRole("list", { name: "Features of Growing the wiki" })).getAllByRole("link");
    expect(hrefs(cards)).toEqual([
      `/wiki/features/regenerate-a-page--${features.regenerate.featureId}`,
      `/wiki/features?domain=${domains.planning}`,
    ]);
    expect(cards[1]!.textContent).toContain("Feature domain, 2 Features");
    // Its head counts what its card counted: its Features at any depth.
    expect(screen.getByText(/^3 Features · 2 link a State chart · 1 relation between them$/)).toBeTruthy();
    expect(featureCard(features.regenerate.featureId).textContent).toContain("1 related");
  });

  it("names the Features of other Feature domains that relate to its own, grouped by Feature", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);

    const outside = screen.getByRole("link", { name: /^Read a Page/ });
    expect(outside.getAttribute("href")).toBe(`/wiki/features/read-a-page--${features.read.featureId}`);
    expect(outside.textContent).toContain("in Reading, with Regenerate a Page (same Page)");
    // And the chip of that Feature domain says so.
    expect(domainCard(domains.reading).textContent).toContain("1 relation");
  });

  it("opens a nested Feature domain under the card of the Feature domain around it, and names the levels above", () => {
    render(<FeatureMapView map={map} place={opened(domains.planning)} selected={null} names={names} />);

    expect(domainCard(domains.growing).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Planning");
    expect(hrefs(crumbs().getAllByRole("link"))).toEqual(["/wiki/features", `/wiki/features?domain=${domains.growing}`]);
    expect(crumbs().getByText("Planning").getAttribute("aria-current")).toBe("page");
    // Closing it goes up one level: to the Feature domain around it.
    expect(href(/^Close/)).toBe(`/wiki/features?domain=${domains.growing}`);
  });

  it("marks a Feature that links a State chart, and leaves one that does not unmarked", () => {
    render(<FeatureMapView map={map} place={opened(domains.planning)} selected={null} names={names} />);

    const build = featureCard(features.build.featureId);
    // The card says so apart from its words, since a Feature's name may hold them.
    expect(build.hasAttribute("data-links-state-chart")).toBe(true);
    expect(build.querySelector("[data-chart-mark='linked']")?.textContent).toBe("State chart");
    expect(JSON.parse(build.dataset.related!)).toEqual([
      { id: features.plan.featureId, kind: "state-chart", tag: "Same State chart" },
    ]);
    cleanup();

    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);
    const regenerate = featureCard(features.regenerate.featureId);
    expect(regenerate.hasAttribute("data-links-state-chart")).toBe(false);
    expect(regenerate.querySelector("[data-chart-mark]")).toBeNull();
  });

  it("says what ties its Features together, each shared thing named as the wiki holds it now, merged where the same Features share it", () => {
    render(<FeatureMapView map={map} place={opened(domains.planning)} selected={null} names={names} />);

    const ties = within(screen.getByRole("region", { name: "What ties these Features together" }));
    const [tie, ...rest] = ties.getAllByRole("listitem").filter((item) => item.hasAttribute("data-tie"));
    expect(rest).toEqual([]);
    expect(tie!.textContent).toContain("The State chart “Plan and generate new Pages”");
    expect(tie!.textContent).toContain("Also the Page “Outline pipeline”.");
    expect(within(tie!).getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Build the initial wiki",
      "Plan the next batch",
    ]);
    expect(JSON.parse(tie!.dataset.related!)).toEqual([
      { id: features.build.featureId, kind: "state-chart", tag: "Links this State chart" },
      { id: features.plan.featureId, kind: "state-chart", tag: "Links this State chart" },
    ]);
  });

  it("keeps the ties that are only source files in a closed list, strongest ties first, and the Features that relate to nothing last", () => {
    const home = newFeatureDomainId();
    const shared = newPageId() as PageId;
    const byPage = (name: string) => testFeature(name, { domainId: home, pages: [{ state: "linked", pageId: shared }] });
    const byFile = (name: string) => testFeature(name, { domainId: home, files: ["src/shared/both.ts"] });
    const mixed = testMap(
      [byPage("One"), byPage("Two"), byFile("Three"), byFile("Four"), testFeature("Alone", { domainId: home })],
      [{ domainId: home, name: "Home", parentDomainId: null }],
    );
    render(<FeatureMapView map={mixed} place={opened(home)} selected={null} names={names} />);

    const region = screen.getByRole("region", { name: "What ties these Features together" });
    const ties = [...region.querySelectorAll("[data-tie]")];
    expect(ties.map((tie) => tie.textContent?.slice(0, 40))).toEqual([
      expect.stringContaining("A Page that is not in this wiki any more"),
      expect.stringContaining("The source file src/shared/both.ts"),
    ]);
    const details = region.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("1 source file cited by more than one of them");
    expect(details.contains(ties[1]!)).toBe(true);
    expect(region.textContent).toContain("Relate to nothing yet: Alone");
    cleanup();

    // With nothing stronger to show, the source files are listed open.
    const filesOnly = testMap(
      [byFile("Three"), byFile("Four")],
      [{ domainId: home, name: "Home", parentDomainId: null }],
    );
    render(<FeatureMapView map={filesOnly} place={opened(home)} selected={null} names={names} />);
    expect(document.querySelector("details")!.open).toBe(true);
  });

  it("opens the Features of no Feature domain as a Feature domain of their own", () => {
    render(<FeatureMapView map={map} place={opened("none")} selected={null} names={names} />);

    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Not in a Feature domain");
    expect(featureCard(features.stray.featureId).getAttribute("href")).toBe(
      `/wiki/features/check-freshness-from-a-terminal--${features.stray.featureId}`,
    );
    expect(screen.getByRole("region", { name: "What ties these Features together" }).textContent).toContain(
      "Relate to nothing yet: Check freshness from a terminal",
    );
    expect(screen.getByText("no relation")).toBeTruthy();
  });

  it("keeps the list one click away", () => {
    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);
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
    // A row leads to the Feature's level: the same URL its card on the map has.
    expect(href(/Regenerate a Page/)).toBe(`/wiki/features/regenerate-a-page--${features.regenerate.featureId}`);
    expect(screen.getByRole("link", { name: /Check freshness from a terminal/ })).toBeTruthy();
    expect(href("Map")).toBe("/wiki/features");
  });

  it("holds the same Features as the map, once every Feature domain is open", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={null} />);

    const listed = [...document.querySelectorAll("[data-feature-list] a[href*='/wiki/features/']")].map((link) =>
      link.getAttribute("href"),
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
    expect(href(/Build the initial wiki/)).toBe(`/wiki/features/build-the-initial-wiki--${features.build.featureId}`);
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

    expect(screen.getByRole("link", { name: /Build the initial wiki/ }).textContent).toContain("State chart");
    expect(screen.getByRole("link", { name: /Regenerate a Page/ }).textContent).not.toContain("State chart");
    // The row says so apart from its words, since a Feature's name may hold them.
    expect(screen.getByRole("link", { name: /Build the initial wiki/ }).hasAttribute("data-links-state-chart")).toBe(true);
    expect(screen.getByRole("link", { name: /Regenerate a Page/ }).hasAttribute("data-links-state-chart")).toBe(false);
  });
});

describe("a Feature selected inside its Feature domain", () => {
  function renderSelected() {
    render(<FeatureMapView map={map} selected={planView} names={names} />);
    return within(screen.getByRole("article", { name: "Plan the next batch" }));
  }

  it("opens its Feature domain, marks its card, and puts the detail right after the card", () => {
    renderSelected();

    expect(domainCard(domains.growing).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Planning");
    const card = featureCard(features.plan.featureId);
    expect(card.getAttribute("aria-current")).toBe("true");
    expect(card.getAttribute("aria-expanded")).toBe("true");
    expect(card.getAttribute("aria-controls")).toBe("detail");
    // The selected card closes it: up one level, to its Feature domain.
    expect(card.getAttribute("href")).toBe(`/wiki/features?domain=${domains.planning}`);
    expect(card.closest("li")!.nextElementSibling!.id).toBe("detail");
    expect(screen.getByRole("heading", { level: 3, name: "Plan the next batch" }).id).toBe("detail-title");
  });

  it("is selected whatever level or form the query names", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={planView} names={names} />);
    expect(screen.getByRole("article", { name: "Plan the next batch" })).toBeTruthy();
    expect(document.querySelector("[data-feature-list]")).toBeNull();
  });

  it("names the levels above it, outermost first, each a link back to its level", () => {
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

  it("lights the cards of its related Features, with the reason in their names, and fades the rest", () => {
    renderSelected();

    const build = featureCard(features.build.featureId);
    expect(build.getAttribute("data-lit")).toBe("related");
    expect(build.getAttribute("data-relation-kind")).toBe("state-chart");
    expect(build.textContent).toContain("Same State chart");
    expect(build.textContent).toContain(
      "Related to Plan the next batch: Both link the State chart “Plan and generate new Pages”, the Page “Outline pipeline” and a Page that is not in this wiki any more, and cite src/plan.ts and src/lib/outline.ts as Map evidence.",
    );
    expect(screen.getByRole("list", { name: "Features of Planning" }).hasAttribute("data-previewing")).toBe(true);
    // The selection is the server's: no card offers a preview of its own.
    expect(document.querySelector("a[data-feature-id][data-related]")).toBeNull();
  });

  it("says on the other Feature domains' chips how many of its related Features they hold", () => {
    const regenerate: FeatureView = {
      ...bare(features.regenerate, [domains.growing]),
      related: [{ feature: features.read, domains: [domainOf(domains.reading)], reasons: [{ kind: "page", pageId: pages.reader, page: null }] }],
    };
    render(<FeatureMapView map={map} selected={regenerate} names={names} />);
    expect(domainCard(domains.reading).textContent).toContain("1 related");
    expect(domainCard("none").textContent).not.toContain("related");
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
    expect(explains.getByRole("link", { name: "Plan and generate new Pages" }).getAttribute("href")).toBe(
      `${owner.url}/chart/${FIXTURE_CHART_ID}?feature=${features.plan.featureId}`,
    );
    expect(explains.getByText(/3 states, 2 transitions/)).toBeTruthy();
  });

  it("shows a deleted Page as missing, with no link to it", () => {
    const detail = renderSelected();
    expect(detail.getByText(pages.deleted)).toBeTruthy();
    const said = (_: string, node: Element | null) =>
      node?.tagName === "SPAN" && /^Page \S+ is not in this wiki any more\.$/.test(node.textContent ?? "");
    expect(detail.getByText(said)).toBeTruthy();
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

  it("groups its related Features under the strongest kind of each pair, each with one sentence that names every reason", () => {
    const related = within(renderSelected().getByRole("region", { name: "Related Features, and why" }));

    expect(related.getByText("Same State chart")).toBeTruthy();
    expect(related.getByText("steps of one task")).toBeTruthy();
    const other = related.getByRole("link", { name: "Build the initial wiki" });
    expect(other.getAttribute("href")).toBe(`/wiki/features/build-the-initial-wiki--${features.build.featureId}`);
    const row = other.closest("li")!;
    expect(row.getAttribute("data-relation-kind")).toBe("state-chart");
    // Both live in Planning: no Feature domain to name.
    expect(row.querySelector("a + span")).toBeNull();
    expect(row.querySelector("p")!.textContent).toBe(
      "Both link the State chart “Plan and generate new Pages”, the Page “Outline pipeline” and a Page that is not in this wiki any more, and cite src/plan.ts and src/lib/outline.ts as Map evidence.",
    );
  });

  it("names a shared State chart by its id when the chart cannot be read, and a related Feature's Feature domain when it is elsewhere", () => {
    const unreadable: FeatureView = {
      ...planView,
      related: [
        {
          feature: features.read,
          domains: [domainOf(domains.reading)],
          reasons: [{ kind: "state-chart", chartId: FIXTURE_CHART_ID, owner: null, task: null }],
        },
      ],
    };
    render(<FeatureMapView map={map} selected={unreadable} names={names} />);

    const row = screen.getByRole("link", { name: "Read a Page" }).closest("li")!;
    expect(row.textContent).toContain("in Reading");
    expect(row.querySelector("p")!.textContent).toBe(`Both link the State chart “${FIXTURE_CHART_ID}”.`);
  });

  it("says so when no Feature relates to it", () => {
    render(<FeatureMapView map={map} selected={bare(features.stray)} names={names} />);

    const related = within(screen.getByRole("region", { name: "Related Features, and why" }));
    expect(related.getByText("No other Feature hands over to it or from it, links the same State chart or Page, or cites the same source file.")).toBeTruthy();
    expect(related.queryByRole("link")).toBeNull();
  });

  it("says where it hands over to and where it is reached from, a target not found here as a named gap", () => {
    render(<FeatureMapView map={map} selected={planView} names={names} />);
    const section = within(screen.getByRole("region", { name: "Hand-overs" }));

    const to = section.getAllByRole("link").filter((link) => link.hasAttribute("data-hand-over"));
    expect(to.map((link) => link.textContent)).toEqual([features.build.name, "Issue a session"]);
    expect(to[1]!.getAttribute("href")).toBe(`/p/${API_PROJECT}/wiki/features/x`);
    expect(
      section.getByText(/Feature 01M7E2E000000000000000000G in project .*: that project is not registered on this machine\./),
    ).toBeTruthy();
    expect(section.getByText("Unverified")).toBeTruthy();
    expect(section.getByRole("link", { name: "Log in" }).getAttribute("href")).toBe(`/p/${API_PROJECT}/wiki/features/y`);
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
    // Escape is the dialog's while it is open: the map does not go up a level under it.
    await userEvent.keyboard("{Escape}");
    expect(router.push).not.toHaveBeenCalled();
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
    render(<FeatureMapView map={map} selected={planView} failedBindings={[failed]} names={names} />);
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
    expect(screen.getAllByText("It moves through screens.").length).toBeGreaterThan(0);
    cleanup();

    render(<FeatureMapView map={map} selected={bare(features.read, [domains.reading])} names={names} />);
    expect(screen.getByText("There is nothing to wait for.")).toBeTruthy();
    expect(screen.getByText(/No State chart suits this Feature/)).toBeTruthy();
    cleanup();

    render(<FeatureMapView map={map} selected={bare(features.regenerate, [domains.growing])} names={names} />);
    expect(screen.getByText("Its steps were not examined.")).toBeTruthy();
    expect(screen.getByText(/Nobody has judged yet/)).toBeTruthy();
  });

  it("reads a Feature with no Page, inside the Features of no Feature domain", () => {
    render(<FeatureMapView map={map} selected={bare(features.stray)} names={names} />);

    const detail = within(screen.getByRole("article", { name: "Check freshness from a terminal" }));
    expect(detail.getByText("No Page explains this Feature yet.")).toBeTruthy();
    expect(detail.getByText("Not in a Feature domain.")).toBeTruthy();
    expect(domainCard("none").getAttribute("aria-expanded")).toBe("true");
    expect(hrefs(crumbs().getAllByRole("link"))).toEqual(["/wiki/features", "/wiki/features?domain=none"]);
  });
});

describe("going up a level", () => {
  it("moves focus to the title of what opened", () => {
    render(<FeatureMapView map={map} selected={planView} names={names} />);
    expect(document.activeElement?.id).toBe("detail-title");
    cleanup();

    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);
    expect(document.activeElement?.id).toBe("panel-title");
  });

  it("goes up one level on Escape: from a Feature to its Feature domain, and from there to the first level", async () => {
    render(<FeatureMapView map={map} selected={planView} names={names} />);
    await userEvent.keyboard("{Escape}");
    expect(router.push).toHaveBeenLastCalledWith(`/wiki/features?domain=${domains.planning}`, { scroll: false });
    cleanup();

    render(<FeatureMapView map={map} place={opened(domains.growing)} selected={null} names={names} />);
    await userEvent.keyboard("{Escape}");
    expect(router.push).toHaveBeenLastCalledWith("/wiki/features", { scroll: false });
  });

});

describe("the action that grows the map", () => {
  it("sits below the first level and below the list, so a run and its result are seen from the Feature map", () => {
    for (const place of [opened(null as never), list()]) {
      render(<FeatureMapView map={map} place={place} selected={null} generate={<p>Discover Features here</p>} />);
      expect(within(screen.getByRole("region", { name: "Feature map" })).getByText("Discover Features here")).toBeTruthy();
      cleanup();
    }
  });
});

describe("a Feature id the map does not hold", () => {
  it("says the Feature moved or was removed and names the id, above the first level", () => {
    render(
      <FeatureMapView map={map} selected={null} notice={<FeatureGoneNotice featureId="01M7GY2WATNX0BQY4JGB736BC8" />} />,
    );
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("This Feature moved or was removed");
    expect(notice.textContent).toContain("01M7GY2WATNX0BQY4JGB736BC8");
    expect(screen.queryByRole("article")).toBeNull();
    expect(domainCards()).toHaveLength(3);
  });

  it("says a retired Feature was removed, with its name and a link to the Feature that took its place", () => {
    const successor = map.features[0]!;
    render(
      <FeatureMapView
        map={map}
        selected={null}
        notice={
          <FeatureGoneNotice
            featureId="01M7GY2WATNX0BQY4JGB736BC8"
            retired={{ name: "Export", successors: [{ featureId: successor.featureId, name: successor.name }] }}
          />
        }
      />,
    );
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("This Feature was removed");
    expect(notice.textContent).toContain("“Export”");
    expect(within(notice).getByRole("link", { name: successor.name }).getAttribute("href")).toContain(
      successor.featureId,
    );
  });

  it("says a retired Feature with nothing in its place is gone from the product", () => {
    render(
      <FeatureMapView
        map={map}
        selected={null}
        notice={<FeatureGoneNotice featureId="01M7GY2WATNX0BQY4JGB736BC8" retired={{ name: "Export", successors: [] }} />}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Nothing took its place");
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

describe("a Feature whose links lead nowhere since a merge", () => {
  /** A merge folded the plan Page into a successor that can take its link, and the chart's owner into one that cannot. */
  const afterMerge: LinkStates = {
    page: (pageId): LinkState => (pageId === pages.plan ? "needs-repair" : pageId === pages.deleted ? "missing" : "live"),
    chart: (): LinkState => "missing",
  };

  it("says Needs repair and Missing on its card, and shows no State chart or relation it no longer has", () => {
    render(
      <FeatureMapView map={map} place={opened(domains.planning)} selected={null} names={names} linkStates={afterMerge} />,
    );

    const build = featureCard(features.build.featureId);
    expect(build.hasAttribute("data-links-state-chart")).toBe(false);
    expect(build.querySelector("[data-chart-mark]")).toBeNull();
    expect(build.querySelector("[data-link-repair-mark='needs-repair']")?.textContent).toBe("Needs repair");
    expect(build.querySelector("[data-link-repair-mark='missing']")?.textContent).toBe("Missing");
    // It shared only the chart and the plan Page with "Plan the next batch": no relation is left.
    expect(JSON.parse(build.dataset.related!)).toEqual([]);
    expect(build.textContent).toContain("no relation");
    expect(featureCard(features.plan.featureId).querySelector("[data-link-repair-mark='missing']")?.textContent).toBe(
      "Missing (2)",
    );
  });

  it("says the same on its list row", () => {
    render(<FeatureMapView map={map} place={list([domains.planning])} selected={null} linkStates={afterMerge} />);

    const build = screen.getByRole("link", { name: /Build the initial wiki/ });
    expect(build.hasAttribute("data-links-state-chart")).toBe(false);
    expect(build.textContent).not.toContain("State chart");
    expect(build.querySelector("[data-link-repair-mark='needs-repair']")).not.toBeNull();
    expect(build.querySelector("[data-link-repair-mark='missing']")).not.toBeNull();
    expect(
      screen.getByRole("link", { name: /Regenerate a Page/ }).querySelector("[data-link-repair-mark]"),
    ).toBeNull();
  });
});
