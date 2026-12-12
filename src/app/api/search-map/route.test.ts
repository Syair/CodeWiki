import { rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { featureMapPath } from "@/lib/wiki/store/layout";
import type { MapSearchIndex } from "@/lib/wiki/search/map-search";
import { featureMapFixture, FIXTURE_CHART_ID } from "@/test/feature-map";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, VALID_MODEL } from "@/test/state-chart-page";

const target = vi.hoisted(() => ({ wikiDir: "", byProject: new Map<string, string>() }));

// The route resolves its project through the machine-local registry; stubbed
// so these cases read scratch wikis and never the registry in the user's home.
// A request naming a project reads that project's wiki.
vi.mock("@/app/api/preamble", () => ({
  requireProjectTarget: async (req: Request) => {
    const wikiDir = target.byProject.get(req.headers.get("x-codewiki-project") ?? "") ?? target.wikiDir;
    return { cwd: wikiDir, wikiDir };
  },
}));

const { GET } = await import("./route");

const { map, pages } = featureMapFixture();

/** The chart's owner Page: the fixture chart, under the id the Feature map links. */
const ownerSource =
  `---\nid: ${pages.chartOwner}\ntitle: Planning run user states\ntype: flow\ngenerated_at_sha: abc123\n---\n\n` +
  stateChartBody(`model={${VALID_MODEL.replace('id: "sign-in"', `id: "${FIXTURE_CHART_ID}"`)}}`);

async function index(): Promise<MapSearchIndex> {
  const res = await GET(new Request("http://localhost/api/search-map"));
  expect(res.status).toBe(200);
  return (await res.json()) as MapSearchIndex;
}

beforeEach(async () => {
  target.wikiDir = await scratchDir("codewiki-search-map-");
  target.byProject.clear();
});
afterEach(async () => {
  await rm(target.wikiDir, { recursive: true, force: true });
  for (const wikiDir of target.byProject.values()) await rm(wikiDir, { recursive: true, force: true });
});

describe("GET /api/search-map", () => {
  it("answers an empty index for a wiki with no Feature map", async () => {
    expect(await index()).toEqual({ features: [], charts: [] });
  });

  it("distinguishes an unreadable map from an absent one without failing the chart search", async () => {
    await writeFile(featureMapPath(target.wikiDir), "{ not json", "utf8");
    expect(await index()).toEqual({ features: [], charts: [], unreadableMap: true });
  });

  it("indexes every Feature, and a chart two Features link once", async () => {
    await writeFile(featureMapPath(target.wikiDir), JSON.stringify(map), "utf8");
    await writePage("planning-run-user-states", ownerSource, { wikiDir: target.wikiDir });

    const { features, charts } = await index();

    expect(features.map((feature) => feature.name)).toEqual(map.features.map((f) => f.name));
    expect(charts).toHaveLength(1);
    expect(charts[0]).toMatchObject({
      ownerPageId: pages.chartOwner,
      ownerTitle: "Planning run user states",
      chartId: FIXTURE_CHART_ID,
      task: "Sign in to the app",
    });
    // The model's states and transitions, each with the URL that focuses it.
    expect(charts[0].parts.map((part) => part.target.focus?.id ?? null)).toEqual([
      null,
      null,
      "form",
      "checking",
      "signed-in",
      "submit",
      "accept",
      "reject",
    ]);
  });

  it("leaves out a chart whose owner Page is not in the wiki", async () => {
    await writeFile(featureMapPath(target.wikiDir), JSON.stringify(map), "utf8");

    const { features, charts } = await index();
    expect(features).toHaveLength(map.features.length);
    expect(charts).toEqual([]);
  });

  it("indexes a State chart no Feature links", async () => {
    await writePage("planning-run-user-states", ownerSource, { wikiDir: target.wikiDir });
    const { features, charts } = await index();
    expect(features).toEqual([]);
    expect(charts.map((chart) => chart.chartId)).toEqual([FIXTURE_CHART_ID]);
  });

  it("never answers one project's index to a request for another, cached or not", async () => {
    const other = await scratchDir("codewiki-search-map-other-");
    target.byProject.set("A", target.wikiDir);
    target.byProject.set("B", other);
    await writeFile(featureMapPath(target.wikiDir), JSON.stringify(map), "utf8");

    const forA = await GET(new Request("http://localhost/api/search-map", { headers: { "x-codewiki-project": "A" } }));
    expect(forA.headers.get("vary")).toBe("x-codewiki-project, x-codewiki-checkout");
    expect(((await forA.json()) as MapSearchIndex).features).toHaveLength(map.features.length);

    // Project B's tab revalidates the answer the browser stored for project A.
    const forB = await GET(
      new Request("http://localhost/api/search-map", {
        headers: { "x-codewiki-project": "B", "if-none-match": forA.headers.get("etag") ?? "" },
      }),
    );
    expect(forB.status).toBe(200);
    expect(forB.headers.get("vary")).toBe("x-codewiki-project, x-codewiki-checkout");
    expect(await forB.json()).toEqual({ features: [], charts: [] });
  });

  it("answers 304 to a caller that already holds the index", async () => {
    const first = await GET(new Request("http://localhost/api/search-map"));
    const again = await GET(
      new Request("http://localhost/api/search-map", {
        headers: { "if-none-match": first.headers.get("etag") ?? "" },
      }),
    );
    expect(again.status).toBe(304);
  });
});
