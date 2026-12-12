import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { domainNodeId, featureNodeId } from "@/lib/wiki/feature-map/flow";
import { newFeatureDomainId, type FeatureDomainId } from "@/lib/wiki/feature-map/id";
import type { DomainKey } from "@/lib/wiki/feature-map/layers";
import type { LinkState, LinkStates } from "@/lib/wiki/feature-map/link-states";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { layOutFeatureMapFlows } from "@/lib/wiki/reader/feature-map-flow";
import type { FeatureView } from "@/lib/wiki/reader/feature-view-model";
import { workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";
import { FIXTURE_CHART_ID, featureMapFixture, testFeature, testMap } from "@/test/feature-map";
import { FeatureGoneNotice } from "./feature-map-notices";
import { FeatureMapUnavailable, type FeatureMapFailure } from "./feature-map-unavailable";
import { FeatureMapView } from "./feature-map-view";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
/** The tab's path: a legacy one, which names no project, unless a test serves the map in one. */
const tab = vi.hoisted(() => ({ pathname: "/wiki/features" }));

vi.mock("next/navigation", () => ({ usePathname: () => tab.pathname, useRouter: () => router }));

// The linked Pages' own freshness comes from the sidebar's rollup, which these tests do not exercise.
vi.mock("@/lib/wiki/freshness/drift-client", () => ({ readDriftRollup: async () => ({ ok: true, data: {} }) }));

const { map, domains, pages, features } = featureMapFixture();

/**
 * The fixture with hand-overs, since it holds none: Build hands over to Plan
 * inside Planning, Plan to Read a Page in Reading, and Read a Page back to
 * Regenerate a Page in Growing the wiki, around Planning.
 */
const next: Record<string, Feature[]> = {
  [features.build.featureId]: [features.plan],
  [features.plan.featureId]: [features.read],
  [features.read.featureId]: [features.regenerate],
};
const handed: FeatureMap = {
  ...map,
  features: map.features.map((feature) => ({
    ...feature,
    handsOverTo: (next[feature.featureId] ?? []).map(({ featureId }) => ({ featureId })),
  })),
};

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

const API_PROJECT = `01M7E2E${"0".repeat(18)}B`;

const domainOf = (id: string) => map.featureDomains.find((d) => d.domainId === id)!;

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

const opened = (domain: DomainKey) => ({ domain, list: false, overview: false, open: [] });
const list = (open: FeatureDomainId[] = []) => ({ domain: null, list: true, overview: false, open });

type ShowProps = Omit<React.ComponentProps<typeof FeatureMapView>, "map" | "selected" | "flows"> & {
  map?: FeatureMap;
  selected?: FeatureView | null;
};

/** The view as the server hands it over: every level laid out from the map and the link states it is shown with. */
async function show({ map: shown = map, selected = null, ...props }: ShowProps = {}) {
  const flows = await layOutFeatureMapFlows(shown, props.linkStates);
  return render(<FeatureMapView map={shown} selected={selected} flows={flows} {...props} />);
}

beforeAll(() => {
  // jsdom implements neither; the view asks for them when a level opens.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
  router.push.mockReset();
  tab.pathname = "/wiki/features";
});

const href = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("href");
const hrefs = (links: Element[]) => links.map((link) => link.getAttribute("href"));
const crumbs = () => within(screen.getByRole("navigation", { name: "Levels of the Feature map" }));
const domainBoxes = () =>
  [...document.querySelectorAll<HTMLAnchorElement>("ol[aria-label='Feature domains'] > li > a[data-domain-key]")];
const domainBox = (key: DomainKey) =>
  document.querySelector<HTMLAnchorElement>(`ol[aria-label='Feature domains'] a[data-domain-key='${key}']`)!;
/** A Feature's box in the open Feature domain's diagram; a chip below it is no box. */
const featureBoxes = () => [
  ...document.querySelectorAll<HTMLAnchorElement>("#panel [data-flow-diagram] a[data-feature-id]"),
];
const featureBox = (id: string) =>
  document.querySelector<HTMLAnchorElement>(`#panel [data-flow-diagram] a[data-feature-id='${id}']`)!;
/** The open Feature domain: its title, its diagram, its chips and the selected Feature. The list a narrow screen reads instead sits outside it. */
const panel = () => within(document.getElementById("panel")!);
const chips = () => [...document.querySelectorAll<HTMLAnchorElement>("#panel a[data-feature-chip]")];
const arrows = () => [...document.querySelectorAll<SVGGElement>("g[data-flow-arrow]")];
/** The second level's arrows as their two ends. */
const ends = () => arrows().map((arrow) => [arrow.dataset.handOverFrom, arrow.dataset.handOverTo]);
const emphasisOf = (from: string, to: string) =>
  document
    .querySelector(`g[data-flow-arrow][data-hand-over-from='${from}'][data-hand-over-to='${to}']`)!
    .getAttribute("data-emphasis");

describe("the first level of the Feature map", () => {
  it("shows the top-level Feature domains as boxes in the map's order, then the Features of none, and draws no Feature", async () => {
    await show();

    expect(hrefs(domainBoxes())).toEqual([
      `/wiki/features?domain=${domains.growing}`,
      `/wiki/features?domain=${domains.reading}`,
      "/wiki/features?domain=none",
    ]);
    // A Feature is drawn a level further down.
    expect(document.querySelector("[data-flow-diagram] a[href*='/wiki/features/']")).toBeNull();
    expect(document.getElementById("panel")).toBeNull();
    expect(screen.getByText("An app that documents a codebase.")).toBeTruthy();
    expect(screen.getByText("Every route under src/app.")).toBeTruthy();
    expect(screen.getByText("Whether the organize dialog is a Feature.")).toBeTruthy();
  });

  it("counts each Feature domain's Features at any depth and the hand-overs that stay inside it, and names no Feature on its box", async () => {
    await show({ map: handed });

    const growing = domainBox(domains.growing);
    expect(growing.textContent).toBe("Growing the wiki3 Features · 1 hand-over inside");
    expect(growing.hasAttribute("data-has-state-chart")).toBe(true);
    const reading = domainBox(domains.reading);
    expect(reading.textContent).toBe("Reading1 Feature · 0 hand-overs inside");
    expect(reading.hasAttribute("data-has-state-chart")).toBe(false);
  });

  it("draws one arrow each way for the hand-overs that cross between two Feature domains, and still draws a Feature domain none crosses", async () => {
    await show({ map: handed });

    // In the map's order of the hand-overs: Read a Page is listed before Plan the next batch.
    expect(arrows().map((arrow) => [arrow.dataset.fromDomain, arrow.dataset.toDomain])).toEqual([
      [domains.reading, domains.growing],
      [domains.growing, domains.reading],
    ]);
    expect(domainBox("none")).toBeTruthy();
  });

  it("labels an arrow with the Feature it leads to, says it as a sentence, and lists its hand-overs on a click", async () => {
    await show({ map: handed });

    // What a screen reader hears is the hand-over itself, not the label's cut words.
    const label = screen.getByRole("button", { name: "Plan the next batch goes on to Read a Page" });
    expect(label.textContent).toBe("Read a Page");
    expect(label.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(label);

    expect(label.getAttribute("aria-expanded")).toBe("true");
    const listed = screen.getByRole("region", { name: "Hand-overs from Growing the wiki to Reading" });
    expect(listed.querySelector("[data-arrow-hand-overs]")!.textContent).toBe(
      "Done with Plan the next batch, the user goes on to Read a Page.",
    );
    expect(hrefs(within(listed).getAllByRole("link"))).toEqual([
      `/wiki/features/plan-the-next-batch--${features.plan.featureId}`,
      `/wiki/features/read-a-page--${features.read.featureId}`,
    ]);
    // The arrow it opened stays lit, and every other fades.
    expect(arrows().map((arrow) => arrow.getAttribute("data-emphasis"))).toEqual(["faded", "lit"]);

    await userEvent.click(within(listed).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: /^Hand-overs from/ })).toBeNull();
    expect(arrows().map((arrow) => arrow.getAttribute("data-emphasis"))).toEqual(["plain", "plain"]);
  });

  it("shares one arrow among the hand-overs from one Feature domain to another, and counts the rest on its label", async () => {
    const both: FeatureMap = {
      ...map,
      features: map.features.map((feature) =>
        feature.featureId === features.build.featureId || feature.featureId === features.plan.featureId
          ? { ...feature, handsOverTo: [{ featureId: features.read.featureId }] }
          : feature,
      ),
    };
    await show({ map: both });

    expect(arrows()).toHaveLength(1);
    const label = screen.getByRole("button", {
      name: "Build the initial wiki goes on to Read a Page; Plan the next batch goes on to Read a Page",
    });
    expect(label.textContent).toBe("Read a Page +1");
  });

  it("says in one line how much of the map relates, and where nothing does", async () => {
    await show();
    expect(
      screen.getByText(/^5 Features in 3 Feature domains\. 4 of them relate to another Feature, because one hands over to another or they share a State chart, a Page or a source file; 1 relates to nothing yet\./),
    ).toBeTruthy();
    cleanup();

    const quiet = newFeatureDomainId();
    const withQuiet = testMap(
      [...map.features, testFeature("Lonely", { domainId: quiet })],
      [...map.featureDomains, { domainId: quiet, name: "Quiet", parentDomainId: null }],
    );
    await show({ map: withQuiet });
    expect(screen.getByText(/2 relate to nothing yet, and no Feature of Quiet relates to any other\./)).toBeTruthy();
  });

  it("draws the same diagram on every load", async () => {
    const diagram = async () => {
      const { container, unmount } = await show({ map: handed });
      const html = container.querySelector("[data-flow-diagram]")!.outerHTML;
      unmount();
      return html;
    };
    expect(await diagram()).toBe(await diagram());
  });

  it("offers the list as its other form, and is read as that list on a narrow screen", async () => {
    await show();

    const forms = within(screen.getByRole("navigation", { name: "Form of the Feature map" }));
    expect(forms.getByRole("link", { name: "Map" }).getAttribute("aria-current")).toBe("true");
    expect(forms.getByRole("link", { name: "List" }).getAttribute("href")).toBe("/wiki/features?view=list");
    // Each is drawn for its own width: the diagram from md up, the list below it.
    expect(document.querySelector("[data-flow-diagram]")!.closest("[class~='md:block']")).not.toBeNull();
    expect(document.querySelector("[data-feature-list]")!.closest("[class~='md:hidden']")).not.toBeNull();
  });

  it("says so when the URL opens a Feature domain the map does not hold, and shows the first level", async () => {
    const unknown = features.read.featureId as never;
    await show({ place: opened(unknown) });

    expect(screen.getByRole("status").textContent).toContain("This Feature domain is not in the map");
    expect(screen.getByRole("status").textContent).toContain(unknown);
    expect(domainBoxes()).toHaveLength(3);
    expect(document.getElementById("panel")).toBeNull();
  });
});

describe("a Feature domain opened as the flow of its hand-overs", () => {
  it("titles the level with the Feature domain, counts its Features and the hand-overs drawn, and draws no other first-level box", async () => {
    await show({ map: handed, place: opened(domains.growing) });

    expect(panel().getByRole("heading", { level: 2, name: "Growing the wiki" }).id).toBe("panel-title");
    expect(screen.getByText("3 Features · 3 hand-overs drawn")).toBeTruthy();
    expect(domainBoxes()).toHaveLength(0);
  });

  it("draws a box for each of its Features a hand-over joins, at any depth, and another Feature domain a hand-over reaches at the edge", async () => {
    await show({ map: handed, place: opened(domains.growing) });

    expect(hrefs(featureBoxes())).toEqual([
      `/wiki/features/build-the-initial-wiki--${features.build.featureId}`,
      `/wiki/features/plan-the-next-batch--${features.plan.featureId}`,
      `/wiki/features/regenerate-a-page--${features.regenerate.featureId}`,
    ]);
    // A box carries the Feature's name only.
    expect(featureBox(features.regenerate.featureId).textContent).toBe("Regenerate a Page");
    const edge = [...document.querySelectorAll<HTMLAnchorElement>("#panel a[data-edge-domain]")];
    expect(hrefs(edge)).toEqual([`/wiki/features?domain=${domains.reading}`]);
    expect(edge[0]!.textContent).toBe("ReadingAnother Feature domain");
    expect(ends()).toEqual([
      [featureNodeId(features.build.featureId), featureNodeId(features.plan.featureId)],
      [domainNodeId(domains.reading), featureNodeId(features.regenerate.featureId)],
      [featureNodeId(features.plan.featureId), domainNodeId(domains.reading)],
    ]);
  });

  it("labels an arrow to or from another Feature domain with the Feature there, and leaves one inside unlabelled", async () => {
    await show({ map: handed, place: opened(domains.growing) });

    const labels = [...document.querySelectorAll("#panel [data-flow-diagram] span[title]")];
    expect(labels.map((label) => label.textContent)).toEqual(["Read a Page", "Read a Page"]);
    expect(labels.map((label) => label.getAttribute("title"))).toEqual([
      "Read a Page goes on to Regenerate a Page",
      "Plan the next batch goes on to Read a Page",
    ]);
  });

  it("says every hand-over it draws in a sentence", async () => {
    await show({ map: handed, place: opened(domains.growing) });

    const said = within(screen.getByRole("list", { name: "Hand-overs of Growing the wiki" }));
    expect(said.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Build the initial wiki goes on to Plan the next batch",
      "Read a Page goes on to Regenerate a Page",
      "Plan the next batch goes on to Read a Page",
    ]);
  });

  it("names its Features with no hand-over below, each a chip that opens it, and draws no diagram when none has one", async () => {
    await show({ place: opened(domains.planning) });

    expect(document.querySelector("#panel [data-flow-diagram]")).toBeNull();
    expect(screen.getByText("No hand-over joins a Feature of Planning to another Feature.")).toBeTruthy();
    expect(screen.getByText("2 Features with no hand-over:")).toBeTruthy();
    expect(hrefs(chips())).toEqual([
      `/wiki/features/build-the-initial-wiki--${features.build.featureId}`,
      `/wiki/features/plan-the-next-batch--${features.plan.featureId}`,
    ]);
    // The chip says so apart from its words, since a Feature's name may hold them.
    expect(chips()[0]!.hasAttribute("data-links-state-chart")).toBe(true);
  });

  it("marks a box that links a State chart, and leaves one that does not unmarked", async () => {
    await show({ map: handed, place: opened(domains.growing) });

    const build = featureBox(features.build.featureId);
    expect(build.hasAttribute("data-links-state-chart")).toBe(true);
    expect(build.textContent).toBe("Build the initial wikiState chart");
    const regenerate = featureBox(features.regenerate.featureId);
    expect(regenerate.hasAttribute("data-links-state-chart")).toBe(false);
    expect(regenerate.textContent).not.toContain("State chart");
  });

  it("opens a nested Feature domain, and names the levels above", async () => {
    await show({ map: handed, place: opened(domains.planning) });

    expect(panel().getByRole("heading", { level: 2 }).textContent).toBe("Planning");
    expect(hrefs(crumbs().getAllByRole("link"))).toEqual(["/wiki/features", `/wiki/features?domain=${domains.growing}`]);
    expect(crumbs().getByText("Planning").getAttribute("aria-current")).toBe("page");
    // Regenerate a Page sits in Growing the wiki, outside it: a hand-over to it is not drawn here.
    expect(featureBoxes()).toHaveLength(2);
  });

  it("opens the Features of no Feature domain as a Feature domain of their own", async () => {
    await show({ place: opened("none") });

    expect(panel().getByRole("heading", { level: 2 }).textContent).toBe("Not in a Feature domain");
    expect(hrefs(chips())).toEqual([`/wiki/features/check-freshness-from-a-terminal--${features.stray.featureId}`]);
  });

  it("keeps the list one click away", async () => {
    await show({ place: opened(domains.growing) });
    expect(href("List")).toBe("/wiki/features?view=list");
  });
});

describe("the Feature map as a list", () => {
  it("shows every top-level Feature domain with its Features, and the Features in none", async () => {
    await show({ place: list() });

    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Growing the wiki",
      "Reading",
      "Not in a Feature domain",
    ]);
    // A row leads to the Feature's level: the same URL its box on the map has.
    expect(href(/Regenerate a Page/)).toBe(`/wiki/features/regenerate-a-page--${features.regenerate.featureId}`);
    expect(screen.getByRole("link", { name: /Check freshness from a terminal/ })).toBeTruthy();
    expect(href("Map")).toBe("/wiki/features");
  });

  it("holds the same Features as the map, once every Feature domain is open", async () => {
    await show({ place: list([domains.planning]) });

    const listed = [...document.querySelectorAll("[data-feature-list] a[href*='/wiki/features/']")].map((link) =>
      link.getAttribute("href"),
    );
    expect(listed.sort()).toEqual(
      map.features
        .map((feature) => `/wiki/features/${feature.name.toLowerCase().replaceAll(" ", "-")}--${feature.featureId}`)
        .sort(),
    );
  });

  it("keeps a nested Feature domain closed until the URL opens it", async () => {
    await show({ place: list() });

    const planning = screen.getByRole("link", { name: /Planning/ });
    expect(planning.getAttribute("aria-expanded")).toBe("false");
    expect(planning.getAttribute("href")).toBe(`/wiki/features?view=list&open=${domains.planning}`);
    expect(screen.queryByRole("link", { name: /Build the initial wiki/ })).toBeNull();
  });

  it("opens a nested Feature domain the URL names, and offers the URL that closes it", async () => {
    await show({ place: list([domains.planning]) });

    const planning = screen.getByRole("link", { name: /^Planning/ });
    expect(planning.getAttribute("aria-expanded")).toBe("true");
    expect(planning.getAttribute("href")).toBe("/wiki/features?view=list");
    expect(href(/Build the initial wiki/)).toBe(`/wiki/features/build-the-initial-wiki--${features.build.featureId}`);
  });

  it("ignores an open Feature domain the map does not hold", async () => {
    await show({ place: list([features.read.featureId as never]) });
    expect(href(/^Planning/)).toBe(`/wiki/features?view=list&open=${domains.planning}`);
  });

  it("keeps a top-level Feature domain out of the URL: it is always open", async () => {
    await show({ place: list([domains.growing, domains.reading]) });
    expect(href(/^Planning/)).toBe(`/wiki/features?view=list&open=${domains.planning}`);
  });

  it("marks a Feature that links a State chart", async () => {
    await show({ place: list([domains.planning]) });

    expect(screen.getByRole("link", { name: /Build the initial wiki/ }).textContent).toContain("State chart");
    expect(screen.getByRole("link", { name: /Regenerate a Page/ }).textContent).not.toContain("State chart");
    // The row says so apart from its words, since a Feature's name may hold them.
    expect(screen.getByRole("link", { name: /Build the initial wiki/ }).hasAttribute("data-links-state-chart")).toBe(true);
    expect(screen.getByRole("link", { name: /Regenerate a Page/ }).hasAttribute("data-links-state-chart")).toBe(false);
  });
});

const overview = { domain: null, list: false, overview: true, open: [] };

describe("the overview of every hand-over", () => {
  it("frames each Feature domain that holds a hand-over, draws every hand-over, and counts the rest in one box", async () => {
    await show({ map: handed, place: overview });

    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBe("true");
    expect(panel().getByRole("heading", { level: 2 }).textContent).toBe("Every hand-over path");
    expect(ends().map(String).sort()).toEqual(
      [
        [features.build, features.plan],
        [features.plan, features.read],
        [features.read, features.regenerate],
      ]
        .map((pair) => String(pair.map((feature) => featureNodeId(feature.featureId))))
        .sort(),
    );
    for (const box of featureBoxes()) expect(box.getAttribute("href")).toMatch(/\?view=overview$/);
  });

  it("lists the Features with no hand-over of a Feature domain on a click of its box", async () => {
    await show({ map: handed, place: overview });

    const alone = document.querySelector<HTMLButtonElement>("button[data-alone-box]")!;
    const count = Number(alone.textContent!.match(/\+(\d+)/)![1]);
    await userEvent.click(alone);

    expect(alone.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll("[data-alone-list] a")).toHaveLength(count);
  });

  it("lights the whole path through a selected Feature and keeps the overview around it", async () => {
    await show({ map: handed, place: overview, selected: planView });

    expect(featureBox(features.plan.featureId).getAttribute("data-emphasis")).toBe("selected");
    for (const arrow of arrows()) expect(arrow.getAttribute("data-emphasis")).toBe("lit");
    expect(screen.getByRole("article", { name: "Plan the next batch" }).id).toBe("detail");
    expect(screen.queryByRole("navigation", { name: "Levels of the Feature map" })).toBeNull();
  });
});

describe("a Feature selected inside its Feature domain", () => {
  async function renderSelected(shown: FeatureMap = map) {
    await show({ map: shown, selected: planView });
    return within(screen.getByRole("article", { name: "Plan the next batch" }));
  }

  it("opens its Feature domain, marks its box, and is read in the panel beside the flow", async () => {
    await renderSelected(handed);

    expect(panel().getByRole("heading", { level: 2 }).textContent).toBe("Planning");
    const box = featureBox(features.plan.featureId);
    expect(box.getAttribute("aria-current")).toBe("true");
    expect(box.getAttribute("data-emphasis")).toBe("selected");
    const detail = screen.getByRole("article", { name: "Plan the next batch" });
    expect(detail.id).toBe("detail");
    expect(detail.hasAttribute("data-selected-feature")).toBe(true);
    expect(screen.getByRole("heading", { level: 3, name: "Plan the next batch" }).id).toBe("detail-title");
  });

  it("marks its chip when no hand-over joins it", async () => {
    await renderSelected();

    const chip = chips().find((link) => link.dataset.featureId === features.plan.featureId)!;
    expect(chip.getAttribute("aria-current")).toBe("true");
    expect(chips().find((link) => link.dataset.featureId === features.build.featureId)!.hasAttribute("aria-current")).toBe(
      false,
    );
  });

  it("is selected whatever level or form the query names", async () => {
    await show({ place: list([domains.planning]), selected: planView });
    expect(screen.getByRole("article", { name: "Plan the next batch" })).toBeTruthy();
    expect(document.querySelector("[data-feature-list]")).toBeNull();
  });

  it("names the levels above it, outermost first, each a link back to its level", async () => {
    await renderSelected();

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

  it("keeps its hand-overs both ways lit and fades the rest", async () => {
    const regenerate: FeatureView = { ...bare(features.regenerate, [domains.growing]) };
    await show({ map: handed, selected: regenerate });

    const [build, plan, reading, regen] = [
      featureNodeId(features.build.featureId),
      featureNodeId(features.plan.featureId),
      domainNodeId(domains.reading),
      featureNodeId(features.regenerate.featureId),
    ];
    expect(emphasisOf(reading, regen)).toBe("lit");
    expect(emphasisOf(build, plan)).toBe("faded");
    expect(emphasisOf(plan, reading)).toBe("faded");
    expect(featureBox(features.regenerate.featureId).getAttribute("data-emphasis")).toBe("selected");
    expect(featureBox(features.build.featureId).getAttribute("data-emphasis")).toBe("faded");
    expect(featureBox(features.plan.featureId).getAttribute("data-emphasis")).toBe("faded");
    cleanup();

    // Selected in the middle of a path, both its hand-overs are lit: the one in and the one out.
    await renderSelected(handed);
    expect(arrows().map((arrow) => arrow.getAttribute("data-emphasis"))).toEqual(["lit", "lit"]);
    expect(featureBox(features.build.featureId).getAttribute("data-emphasis")).toBe("lit");
  });

  it("shows the goal, the outcome, the boundary and how many of its links lead somewhere, then the actor and the Feature domain", async () => {
    const detail = await renderSelected();
    expect(detail.getByText("Goal of Plan the next batch.")).toBeTruthy();
    expect(detail.getByText("Outcome of Plan the next batch.")).toBeTruthy();
    expect(detail.getByText("Boundary of Plan the next batch.")).toBeTruthy();
    // The deleted Page and the pending links lead nowhere: only one Page and one chart count.
    expect(document.querySelector("[data-link-counts]")!.textContent).toBe("1 Page · 1 State chart · 2 source files");
    const about = within(detail.getByRole("region", { name: "About this Feature" }));
    for (const text of ["A maintainer", "Growing the wiki › Planning"]) {
      expect(about.getByText(text)).toBeTruthy();
    }
    // Said once, above, and not again in the facts.
    expect(about.queryByText("Outcome of Plan the next batch.")).toBeNull();
    expect(about.queryByText("Boundary of Plan the next batch.")).toBeNull();
  });

  it("links a Page and a State chart with the Feature as return context", async () => {
    const explains = within((await renderSelected()).getByRole("region", { name: "What explains it" }));
    expect(explains.getByRole("link", { name: "Outline pipeline" }).getAttribute("href")).toBe(
      `/wiki/outline-pipeline--${pages.plan}?feature=${features.plan.featureId}`,
    );
    expect(explains.getByRole("link", { name: "Plan and generate new Pages" }).getAttribute("href")).toBe(
      `${owner.url}/chart/${FIXTURE_CHART_ID}?feature=${features.plan.featureId}`,
    );
    expect(explains.getByText(/3 states, 2 transitions/)).toBeTruthy();
  });

  it("shows a deleted Page as missing, with no link to it", async () => {
    const detail = await renderSelected();
    expect(detail.getByText(pages.deleted)).toBeTruthy();
    const said = (_: string, node: Element | null) =>
      node?.tagName === "SPAN" && /^Page \S+ is not in this wiki any more\.$/.test(node.textContent ?? "");
    expect(detail.getByText(said)).toBeTruthy();
    const links = detail.getAllByRole("link").map((link) => link.getAttribute("href") ?? "");
    expect(links.some((link) => link.includes(pages.deleted))).toBe(false);
  });

  it("says what a pending link is waiting for, and it is no link", async () => {
    const explains = within((await renderSelected()).getByRole("region", { name: "What explains it" }));

    expect(explains.getByText("Waiting for a Page:")).toBeTruthy();
    expect(explains.getByText("A Page on the review queue.")).toBeTruthy();
    expect(explains.getByText("Waiting for a State chart:")).toBeTruthy();
    expect(explains.getByText("A chart for the review step.")).toBeTruthy();
    expect(explains.getByText("A Page on the review queue.").closest("a")).toBeNull();
    expect(explains.getByText("A chart for the review step.").closest("a")).toBeNull();
    const plan = explains.getByRole("link", { name: "Plan Pages or link an existing Page" });
    expect(plan.getAttribute("href")).toContain(`/wiki/plan?scope=feature&featureId=${features.plan.featureId}`);
    expect(explains.getAllByRole("link")).toHaveLength(3);
  });

  it("offers to write a State chart the Feature waits for into a Page it links", async () => {
    const detail = await renderSelected();
    expect(detail.getByRole("heading", { name: "State charts to write" })).toBeTruthy();
    expect(detail.getByRole("button", { name: "Add this chart to a Page" })).toBeTruthy();
  });

  it("says in words what it shares with other Features, each with one sentence that names every reason, and no hand-over among them", async () => {
    const withHandOver: FeatureView = {
      ...planView,
      related: [
        ...planView.related,
        {
          feature: features.read,
          domains: [domainOf(domains.reading)],
          reasons: [
            {
              kind: "hand-over",
              from: { featureId: features.plan.featureId, name: features.plan.name },
              to: { featureId: features.read.featureId, name: features.read.name },
            },
          ],
        },
      ],
    };
    await show({ selected: withHandOver });
    const shared = within(screen.getByRole("region", { name: "Shares a State chart, a Page or a source file with" }));

    const other = shared.getByRole("link", { name: "Build the initial wiki" });
    expect(other.getAttribute("href")).toBe(`/wiki/features/build-the-initial-wiki--${features.build.featureId}`);
    const row = other.closest("li")!;
    expect(row.getAttribute("data-relation-kind")).toBe("state-chart");
    // Both live in Planning: no Feature domain to name.
    expect(row.querySelector("a + span")).toBeNull();
    expect(row.querySelector("p")!.textContent).toBe(
      "Both link the State chart “Plan and generate new Pages”, the Page “Outline pipeline” and a Page that is not in this wiki any more, and cite src/plan.ts and src/lib/outline.ts as Map evidence.",
    );
    // A hand-over is drawn and listed under Hand-overs: it is not said again here.
    expect(shared.queryByRole("link", { name: "Read a Page" })).toBeNull();
  });

  it("names a shared State chart by its id when the chart cannot be read, and a related Feature's Feature domain when it is elsewhere", async () => {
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
    await show({ selected: unreadable });

    const row = screen.getByRole("link", { name: "Read a Page" }).closest("li")!;
    expect(row.textContent).toContain("in Reading");
    expect(row.querySelector("p")!.textContent).toBe(`Both link the State chart “${FIXTURE_CHART_ID}”.`);
  });

  it("says so when it shares nothing with another Feature", async () => {
    await show({ selected: bare(features.stray) });

    const shared = within(screen.getByRole("region", { name: "Shares a State chart, a Page or a source file with" }));
    expect(shared.getByText("No other Feature links the same State chart or Page, or cites the same source file.")).toBeTruthy();
    expect(shared.queryByRole("link")).toBeNull();
  });

  it("says where it goes on to and where it is reached from, a target not found here as a named gap", async () => {
    await show({ selected: planView });
    const section = within(screen.getByRole("region", { name: "Hand-overs" }));

    const to = section.getAllByRole("link").filter((link) => link.hasAttribute("data-hand-over"));
    expect(to.map((link) => link.textContent)).toEqual([features.build.name, "Issue a session"]);
    expect(to[1]!.getAttribute("href")).toBe(`/p/${API_PROJECT}/wiki/features/x`);
    expect(
      section.getByText(/Feature 01M7E2E000000000000000000G in project .*: that project is not registered on this machine\./),
    ).toBeTruthy();
    expect(section.getByText("Unverified")).toBeTruthy();
    const from = section.getByRole("link", { name: "Log in" });
    expect(from.getAttribute("href")).toBe(`/p/${API_PROJECT}/wiki/features/y`);
    expect(from.hasAttribute("data-reached-from")).toBe(true);
  });

  it("shows the Feature on the Feature map of each Workspace its project is in, and offers none outside a project", async () => {
    const view = { ...planView, workspaces: [{ id: "ws1", name: "Shop" }] };
    await show({ selected: view });
    expect(screen.queryByRole("link", { name: /Workspace map/ })).toBeNull();
    cleanup();

    tab.pathname = `/p/${API_PROJECT}/wiki/features`;
    await show({ selected: view });
    // The Workspace's own URL: no project prefix, so it opens whichever project the tab shows (COD-301).
    expect(href("Show in the Shop Workspace map")).toBe(
      workspaceMapUrl("ws1", { member: API_PROJECT as ProjectId, feature: features.plan.featureId }),
    );
    expect(href("Show in the Shop Workspace map")).toMatch(/^\/w\/ws1\/map\?/);
  });

  it("says an uncaptured piece of Map evidence is not captured, and never calls it Fresh", async () => {
    const detail = await renderSelected();
    expect(detail.getByText("src/plan.ts # runBatch")).toBeTruthy();
    expect(detail.getByText("Not captured")).toBeTruthy();
    expect(detail.queryByText(/fresh/i)).toBeNull();
  });

  it("says when Map evidence was captured, against which commit, and that the tree had changes", async () => {
    const detail = await renderSelected();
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
    const detail = await renderSelected();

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
    await show({ selected: planView, failedBindings: [failed] });
    const detail = within(screen.getByRole("article", { name: "Plan the next batch" }));

    expect(detail.getByText("A Page was published and is not linked to this Feature")).toBeTruthy();
    expect(detail.getByText("review-queue")).toBeTruthy();
    expect(detail.getByText(/The Feature map changed since this run started\./)).toBeTruthy();

    await userEvent.click(detail.getByRole("button", { name: "Retry binding" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const bind = fetchMock.mock.calls.find(([input, init]) => init?.method === "POST" && String(input).endsWith("/bind"))!;
    expect(JSON.parse(String(bind[1]?.body))).toEqual({ id: "binding-1" });
  });

  it("shows no binding notice on a Feature whose bindings held", async () => {
    const detail = await renderSelected();
    expect(detail.queryByRole("button", { name: "Retry binding" })).toBeNull();
  });

  it("gives the reason where a State chart suits it, does not apply or was not judged", async () => {
    await renderSelected();
    expect(screen.getByText(/A State chart suits this Feature\./)).toBeTruthy();
    expect(screen.getAllByText("It moves through screens.").length).toBeGreaterThan(0);
    cleanup();

    await show({ selected: bare(features.read, [domains.reading]) });
    expect(screen.getByText("There is nothing to wait for.")).toBeTruthy();
    expect(screen.getByText(/No State chart suits this Feature/)).toBeTruthy();
    cleanup();

    await show({ selected: bare(features.regenerate, [domains.growing]) });
    expect(screen.getByText("Its steps were not examined.")).toBeTruthy();
    expect(screen.getByText(/Nobody has judged yet/)).toBeTruthy();
  });

  it("reads a Feature with no Page, inside the Features of no Feature domain", async () => {
    await show({ selected: bare(features.stray) });

    const detail = within(screen.getByRole("article", { name: "Check freshness from a terminal" }));
    expect(detail.getByText("No Page explains this Feature yet.")).toBeTruthy();
    expect(detail.getByText("Not in a Feature domain.")).toBeTruthy();
    expect(panel().getByRole("heading", { level: 2 }).textContent).toBe("Not in a Feature domain");
    expect(chips()[0]!.getAttribute("aria-current")).toBe("true");
    expect(hrefs(crumbs().getAllByRole("link"))).toEqual(["/wiki/features", "/wiki/features?domain=none"]);
  });
});

describe("going up a level", () => {
  it("moves focus to the title of what opened", async () => {
    await show({ selected: planView });
    expect(document.activeElement?.id).toBe("detail-title");
    cleanup();

    await show({ place: opened(domains.growing) });
    expect(document.activeElement?.id).toBe("panel-title");
  });

  it("goes up one level on Escape: from a Feature to its Feature domain, and from there to the first level", async () => {
    await show({ selected: planView });
    await userEvent.keyboard("{Escape}");
    expect(router.push).toHaveBeenLastCalledWith(`/wiki/features?domain=${domains.planning}`, { scroll: false });
    cleanup();

    await show({ place: opened(domains.growing) });
    await userEvent.keyboard("{Escape}");
    expect(router.push).toHaveBeenLastCalledWith("/wiki/features", { scroll: false });
  });
});

describe("the action that grows the map", () => {
  it("sits below the first level and below the list, so a run and its result are seen from the Feature map", async () => {
    for (const place of [opened(null as never), list()]) {
      await show({ place, generate: <p>Discover Features here</p> });
      expect(within(screen.getByRole("region", { name: "Feature map" })).getByText("Discover Features here")).toBeTruthy();
      cleanup();
    }
  });
});

describe("a Feature id the map does not hold", () => {
  it("says the Feature moved or was removed and names the id, above the first level", async () => {
    await show({ notice: <FeatureGoneNotice featureId="01M7GY2WATNX0BQY4JGB736BC8" /> });
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("This Feature moved or was removed");
    expect(notice.textContent).toContain("01M7GY2WATNX0BQY4JGB736BC8");
    expect(screen.queryByRole("article")).toBeNull();
    expect(domainBoxes()).toHaveLength(3);
  });

  it("says a retired Feature was removed, with its name and a link to the Feature that took its place", async () => {
    const successor = map.features[0]!;
    await show({
      notice: (
        <FeatureGoneNotice
          featureId="01M7GY2WATNX0BQY4JGB736BC8"
          retired={{ name: "Export", successors: [{ featureId: successor.featureId, name: successor.name }] }}
        />
      ),
    });
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("This Feature was removed");
    expect(notice.textContent).toContain("“Export”");
    expect(within(notice).getByRole("link", { name: successor.name }).getAttribute("href")).toContain(
      successor.featureId,
    );
  });

  it("says a retired Feature with nothing in its place is gone from the product", async () => {
    await show({
      notice: <FeatureGoneNotice featureId="01M7GY2WATNX0BQY4JGB736BC8" retired={{ name: "Export", successors: [] }} />,
    });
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

  it("draws no State chart on its box or its Feature domain's once the chart leads nowhere", async () => {
    await show({ map: handed, place: opened(domains.growing), linkStates: afterMerge });

    const build = featureBox(features.build.featureId);
    expect(build.hasAttribute("data-links-state-chart")).toBe(false);
    expect(build.textContent).toBe("Build the initial wiki");
    cleanup();

    await show({ map: handed, linkStates: afterMerge });
    expect(domainBox(domains.growing).hasAttribute("data-has-state-chart")).toBe(false);
  });

  it("says Needs repair and Missing on its list row", async () => {
    await show({ place: list([domains.planning]), linkStates: afterMerge });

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
