import { describe, expect, it, vi } from "vitest";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { PageSuccessors } from "@/lib/wiki/store/page-successors";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { FIXTURE_CHART_ID, featureMapFixture } from "@/test/feature-map";
import { linkStatesOf } from "./feature-view-model";
import {
  findWikiPage,
  indexWikiPages,
  nameSharedThings,
  resolveLinks,
  resolveStateChart,
  viewFeature,
  viewReason,
  type ReadPageCharts,
} from "./feature-view";

const { map, pages, features } = featureMapFixture();

function page(id: string, slug: string, title: string | null): LoadedPage {
  const source = title === null ? "no frontmatter\n" : `---\ntitle: ${title}\ntype: flow\n---\n\nBody of ${slug}.\n`;
  return { slug, source, frontmatter: null, body: null, id };
}

const chartOwner = page(pages.chartOwner, "planning-run-user-states", "Planning run user states");
const index = indexWikiPages([
  page(pages.plan, "outline-pipeline", "Outline pipeline"),
  chartOwner,
  page(pages.reader, "reader-shell", null),
]);

const model = { id: FIXTURE_CHART_ID, task: "Plan and generate new Pages" } as StateChartModel;

/** Reads the fixture chart out of its owner Page, and no chart out of any other. */
const readCharts: ReadPageCharts = async (source) => ({
  ok: true,
  charts: source === chartOwner.source ? [model] : [],
});

describe("findWikiPage", () => {
  it("returns the Page's current title, its project-relative permalink and the slug of its file", () => {
    expect(findWikiPage(index, pages.plan)).toEqual({
      id: pages.plan,
      title: "Outline pipeline",
      url: `/wiki/outline-pipeline--${pages.plan}`,
      slug: "outline-pipeline",
    });
  });

  it("falls back to the storage slug for a Page whose title cannot be read", () => {
    expect(findWikiPage(index, pages.reader)?.title).toBe("reader-shell");
  });

  it("returns null for an id no Page of the wiki holds", () => {
    expect(findWikiPage(index, pages.deleted)).toBeNull();
  });
});

describe("resolveStateChart", () => {
  it("returns the model its owner Page holds", async () => {
    expect(await resolveStateChart(index, pages.chartOwner, FIXTURE_CHART_ID, readCharts)).toEqual({
      status: "ok",
      owner: expect.objectContaining({ id: pages.chartOwner, title: "Planning run user states" }),
      model,
    });
  });

  it("says so when no Page has the owner Page id, and never reads a chart then", async () => {
    const read = vi.fn(readCharts);
    expect(await resolveStateChart(index, pages.deleted, FIXTURE_CHART_ID, read)).toEqual({
      status: "owner-missing",
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("says what is wrong with an owner Page that cannot be read", async () => {
    const broken: ReadPageCharts = async () => ({ ok: false, errors: ["Unknown component <Rogue>"] });
    expect(await resolveStateChart(index, pages.chartOwner, FIXTURE_CHART_ID, broken)).toMatchObject({
      status: "owner-malformed",
      errors: ["Unknown component <Rogue>"],
    });
  });

  it("lists the charts the owner Page does hold when it holds no chart of that id", async () => {
    expect(await resolveStateChart(index, pages.chartOwner, "another-chart", readCharts)).toMatchObject({
      status: "chart-missing",
      held: [FIXTURE_CHART_ID],
    });
  });
});

describe("viewFeature", () => {
  it("resolves every Page link in the map's order: linked, missing and pending", async () => {
    const view = await viewFeature(map, features.plan, index, readCharts);

    expect(view.pages).toEqual([
      { state: "linked", page: expect.objectContaining({ id: pages.plan, title: "Outline pipeline" }) },
      { state: "missing", pageId: pages.deleted },
      { state: "pending", description: "A Page on the review queue." },
    ]);
  });

  it("resolves every State chart link: the model for a linked one, the description for a pending one", async () => {
    const view = await viewFeature(map, features.plan, index, readCharts);

    expect(view.charts).toEqual([
      { state: "linked", owner: expect.objectContaining({ id: pages.chartOwner }), model },
      { state: "pending", description: "A chart for the review step." },
    ]);
  });

  it("reports a chart whose owner Page is gone as unavailable, with the ids the map named", async () => {
    const withoutOwner = indexWikiPages([page(pages.plan, "outline-pipeline", "Outline pipeline")]);
    const view = await viewFeature(map, features.build, withoutOwner, readCharts);

    expect(view.charts).toEqual([
      {
        state: "unavailable",
        ownerPageId: pages.chartOwner,
        chartId: FIXTURE_CHART_ID,
        resolution: { status: "owner-missing" },
      },
    ]);
  });

  it("lists no chart for a Feature a State chart does not suit, or was not judged for", async () => {
    expect((await viewFeature(map, features.read, index, readCharts)).charts).toEqual([]);
    expect((await viewFeature(map, features.regenerate, index, readCharts)).charts).toEqual([]);
  });

  it("names the Feature domains around the Feature, outermost first", async () => {
    const view = await viewFeature(map, features.plan, index, readCharts);
    expect(view.domains.map((domain) => domain.name)).toEqual(["Growing the wiki", "Planning"]);
    expect((await viewFeature(map, features.stray, index, readCharts)).domains).toEqual([]);
  });

  it("is readable for a Feature with no Page at all", async () => {
    const view = await viewFeature(map, features.stray, index, readCharts);
    expect(view).toMatchObject({ feature: features.stray, pages: [], charts: [], related: [] });
  });

  it("names the Features that relate to it, each with what the two share as the wiki holds it", async () => {
    const view = await viewFeature(map, features.plan, index, readCharts);

    expect(view.related).toEqual([
      {
        feature: features.build,
        domains: [expect.objectContaining({ name: "Growing the wiki" }), expect.objectContaining({ name: "Planning" })],
        reasons: [
          {
            kind: "state-chart",
            chartId: FIXTURE_CHART_ID,
            owner: expect.objectContaining({ id: pages.chartOwner, title: "Planning run user states" }),
            task: "Plan and generate new Pages",
          },
          { kind: "page", pageId: pages.plan, page: expect.objectContaining({ title: "Outline pipeline" }) },
        ],
      },
    ]);
  });

  it("drops a relation whose shared Page or State chart the wiki no longer holds", async () => {
    const empty = indexWikiPages([]);

    // build and plan share only the chart and the plan Page, so with both gone they share nothing.
    expect((await viewFeature(map, features.plan, empty, readCharts)).related).toEqual([]);
    expect((await viewFeature(map, features.plan, index, readCharts)).related).toHaveLength(1);
  });
});

describe("nameSharedThings", () => {
  it("names a Page by its current title and a State chart by its task, each chart read once", async () => {
    const read = vi.fn(readCharts);
    const names = await nameSharedThings(map, index, read);

    expect(names.page(pages.plan)?.title).toBe("Outline pipeline");
    expect(names.chartTask(pages.chartOwner, FIXTURE_CHART_ID)).toBe("Plan and generate new Pages");
    // build and plan both link the chart: it is one chart, read once.
    expect(read).toHaveBeenCalledTimes(1);
    expect(viewReason({ kind: "state-chart", ownerPageId: pages.chartOwner, chartId: FIXTURE_CHART_ID }, names)).toEqual({
      kind: "state-chart",
      chartId: FIXTURE_CHART_ID,
      owner: expect.objectContaining({ title: "Planning run user states" }),
      task: "Plan and generate new Pages",
    });
  });

  it("says nothing of a Page the wiki no longer holds, or of a chart it cannot read", async () => {
    const names = await nameSharedThings(map, indexWikiPages([]), readCharts);

    expect(names.page(pages.plan)).toBeNull();
    expect(names.chartTask(pages.chartOwner, FIXTURE_CHART_ID)).toBeNull();
    expect(viewReason({ kind: "page", pageId: pages.deleted }, names)).toEqual({
      kind: "page",
      pageId: pages.deleted,
      page: null,
    });
  });
});

describe("a link to a Page a structural change dissolved", () => {
  const successors = (entries: [gone: PageId, successor: PageId | null][]): PageSuccessors =>
    new Map(
      entries.map(([gone, successor]) => [
        gone.toUpperCase(),
        { pageId: gone, title: "Gone", successor, dissolvedAt: "2026-11-26T00:00:00.000Z" },
      ]),
    );

  it("needs repair and names the successor the wiki recorded, followed to a Page on disk", async () => {
    const between = newPageId();
    const record = successors([
      [pages.deleted, between],
      [between, pages.plan],
    ]);
    const view = await viewFeature(map, features.plan, index, readCharts, record);

    expect(view.pages[1]).toEqual({
      state: "missing",
      pageId: pages.deleted,
      successor: expect.objectContaining({ id: pages.plan, title: "Outline pipeline" }),
    });
  });

  it("is only missing when the Page was deleted with no successor, or the record knows nothing of it", async () => {
    for (const record of [successors([[pages.deleted, null]]), successors([])]) {
      const view = await viewFeature(map, features.plan, index, readCharts, record);
      expect(view.pages[1]).toEqual({ state: "missing", pageId: pages.deleted });
    }
  });

  it("offers a chart link to the successor only when the successor holds a chart of the same id", async () => {
    const successor = page(newPageId(), "merged-planning", "Merged planning");
    const holding = indexWikiPages([page(pages.plan, "outline-pipeline", "Outline pipeline"), successor]);
    const record = successors([[pages.chartOwner, successor.id as PageId]]);

    const holds: ReadPageCharts = async (source) => ({ ok: true, charts: source === successor.source ? [model] : [] });
    const offered = await viewFeature(map, features.build, holding, holds, record);
    expect(offered.charts[0]).toMatchObject({
      state: "unavailable",
      resolution: {
        status: "owner-missing",
        successor: { owner: expect.objectContaining({ id: successor.id }), holdsChart: true },
      },
    });

    const holdsNone: ReadPageCharts = async () => ({ ok: true, charts: [] });
    const refused = await viewFeature(map, features.build, holding, holdsNone, record);
    expect(refused.charts[0]).toMatchObject({ resolution: { successor: { holdsChart: false } } });
  });
});

describe("linkStatesOf", () => {
  it("reads each link in the words the Feature's own level uses: live, needs repair or missing", async () => {
    const successor = page(newPageId(), "merged-planning", "Merged planning");
    const wiki = indexWikiPages([page(pages.reader, "reader-shell", "Reader"), successor]);
    const record: PageSuccessors = new Map([
      [pages.plan.toUpperCase(), { pageId: pages.plan, title: "Plan", successor: successor.id as PageId, dissolvedAt: "2026-11-26T00:00:00.000Z" }],
      [pages.chartOwner.toUpperCase(), { pageId: pages.chartOwner, title: "Owner", successor: successor.id as PageId, dissolvedAt: "2026-11-26T00:00:00.000Z" }],
    ]);
    const holdsNone: ReadPageCharts = async () => ({ ok: true, charts: [] });
    const states = linkStatesOf(await resolveLinks(map.features, wiki, holdsNone, record));

    expect(states.page(pages.reader)).toBe("live");
    expect(states.page(pages.plan)).toBe("needs-repair");
    expect(states.page(pages.deleted)).toBe("missing");
    // The owner's successor holds no chart of that id: there is nothing to bind it to.
    expect(states.chart(pages.chartOwner, FIXTURE_CHART_ID)).toBe("missing");

    const holds: ReadPageCharts = async (source) => ({ ok: true, charts: source === successor.source ? [model] : [] });
    const bound = linkStatesOf(await resolveLinks(map.features, wiki, holds, record));
    expect(bound.chart(pages.chartOwner, FIXTURE_CHART_ID)).toBe("needs-repair");
    expect(linkStatesOf(await resolveLinks(map.features, index, readCharts)).chart(pages.chartOwner, FIXTURE_CHART_ID)).toBe("live");
  });
});
