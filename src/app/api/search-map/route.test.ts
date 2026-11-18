import { rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { featureMapPath } from "@/lib/wiki/store/layout";
import type { MapSearchIndex } from "@/lib/wiki/search/map-search";
import { featureMapFixture, FIXTURE_CHART_ID } from "@/test/feature-map";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, VALID_MODEL } from "@/test/state-chart-page";

const target = vi.hoisted(() => ({ wikiDir: "" }));

// The route resolves its project through the machine-local registry; stubbed
// so these cases read one scratch wiki and never the registry in the user's home.
vi.mock("@/app/api/preamble", () => ({
  requireProjectTarget: async () => ({ cwd: target.wikiDir, wikiDir: target.wikiDir }),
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
});
afterEach(() => rm(target.wikiDir, { recursive: true, force: true }));

describe("GET /api/search-map", () => {
  it("answers an empty index for a wiki with no Feature map", async () => {
    expect(await index()).toEqual({ features: [], charts: [] });
  });

  it("answers an empty index, and no error, for a Feature map that cannot be read", async () => {
    await writeFile(featureMapPath(target.wikiDir), "{ not json", "utf8");
    expect(await index()).toEqual({ features: [], charts: [] });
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
