import { describe, expect, it } from "vitest";
import type { PageId } from "@/lib/wiki/page/id-format";
import { compilePageWithComponents } from "@/lib/wiki/page/compile-core";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { featureMapFixture } from "@/test/feature-map";
import { stateChartPage } from "@/test/state-chart-page";
import {
  buildMapSearchIndex,
  EMPTY_MAP_SEARCH_INDEX,
  mapSearchTokens,
  searchMap,
  type MapSearchIndex,
} from "./map-search";

const { map, features } = featureMapFixture();
const OWNER = { id: "01KVVYDKKCYH7BVQH2V7XA6S05" as PageId, title: "Sign-in" };
const CHART_URL = `/wiki/sign-in--${OWNER.id}/chart/sign-in`;

async function signInChart(): Promise<StateChartModel> {
  const compiled = await compilePageWithComponents(stateChartPage(), {
    Citation: () => null,
    StateChart: () => null,
  } as never);
  return compiled.stateCharts[0];
}

async function index(): Promise<MapSearchIndex> {
  return buildMapSearchIndex(map, [{ owner: OWNER, model: await signInChart() }]);
}

describe("searchMap over Features", () => {
  it("finds a Feature by its full name and lands on the Feature", async () => {
    const { features: hits } = searchMap(await index(), "Plan the next batch");

    expect(hits).toEqual([
      {
        kind: "feature",
        featureId: features.plan.featureId,
        title: "Plan the next batch",
        // A match in the name shows the goal as its line of text.
        snippet: "Goal of Plan the next batch.",
        url: `/wiki/features/plan-the-next-batch--${features.plan.featureId}`,
      },
    ]);
  });

  it("matches the goal, the boundary and the non-goals, and shows the text that matched", () => {
    const withNonGoal = buildMapSearchIndex(
      { ...map, features: [{ ...features.read, nonGoals: ["Editing a Page in the browser."] }] },
      [],
    );

    expect(searchMap(withNonGoal, "editing browser").features).toEqual([
      expect.objectContaining({ title: "Read a Page", snippet: "Editing a Page in the browser." }),
    ]);
    expect(searchMap(withNonGoal, "boundary of read").features).toHaveLength(1);
    expect(searchMap(withNonGoal, "goal of read").features[0]?.snippet).toBe("Goal of Read a Page.");
  });

  it("needs every term, in any part of the Feature and in any case", async () => {
    const all = await index();
    expect(searchMap(all, "PLAN batch").features.map((hit) => hit.title)).toEqual([
      "Plan the next batch",
    ]);
    expect(searchMap(all, "plan nonexistent").features).toEqual([]);
  });

  it("lists matches in the Feature map's order, which is no ranking", async () => {
    expect(searchMap(await index(), "page").features.map((hit) => hit.title)).toEqual(
      map.features.filter((f) => /page/i.test(f.name)).map((f) => f.name),
    );
  });

  it("does not match a Feature's actor, outcome or evidence", async () => {
    const all = await index();
    expect(searchMap(all, "maintainer").features).toEqual([]);
    expect(searchMap(all, "outcome").features).toEqual([]);
    expect(searchMap(all, "src").features).toEqual([]);
  });
});

describe("searchMap over State charts", () => {
  it("finds a chart by a transition's event and lands on that transition", async () => {
    expect(searchMap(await index(), "submits the form").charts).toEqual([
      {
        kind: "state-chart",
        ownerPageId: OWNER.id,
        chartId: "sign-in",
        title: "Sign in to the app",
        ownerTitle: "Sign-in",
        snippet: "Submits the form · Both fields are filled · Button -> spinner, and the fields lock",
        focus: { kind: "transition", id: "submit" },
        url: `${CHART_URL}?transition=submit`,
      },
    ]);
  });

  it("matches a guard and an effect, read from the model", async () => {
    const all = await index();
    expect(searchMap(all, "both fields").charts[0]?.focus).toEqual({ kind: "transition", id: "submit" });
    expect(searchMap(all, "error appears").charts[0]?.focus).toEqual({
      kind: "transition",
      id: "reject",
    });
  });

  it("lands on a state when a state's label is what matched", async () => {
    expect(searchMap(await index(), "spinner replaces").charts[0]).toMatchObject({
      focus: { kind: "state", id: "checking" },
      url: `${CHART_URL}?state=checking`,
      snippet: "A spinner replaces the button",
    });
  });

  it("lands on the chart itself for a match in its task or its actor", async () => {
    const all = await index();
    expect(searchMap(all, "sign in to the app").charts[0]).toMatchObject({ focus: null, url: CHART_URL });
    expect(searchMap(all, "visitor").charts[0]).toMatchObject({ focus: null, url: CHART_URL });
  });

  it("lands on the part that holds the most terms when they are spread over several", async () => {
    // "dashboard" is in a state and in a transition; "accepts" only in the transition.
    expect(searchMap(await index(), "dashboard accepts").charts[0]?.focus).toEqual({
      kind: "transition",
      id: "accept",
    });
  });

  it("returns one hit for one chart, however many of its parts match", async () => {
    expect(searchMap(await index(), "the").charts).toHaveLength(1);
  });

  it("does not match what the model does not hold as search text", async () => {
    const all = await index();
    // Evidence keys, unknowns and the scope are not search text.
    expect(searchMap(all, "auth.ts").charts).toEqual([]);
    expect(searchMap(all, "single sign-on").charts).toEqual([]);
  });
});

describe("searchMap with nothing to search", () => {
  it("matches nothing for an empty query", async () => {
    expect(searchMap(await index(), "   ")).toEqual({ features: [], charts: [] });
    expect(mapSearchTokens("  Plan   Batch ")).toEqual(["plan", "batch"]);
  });

  it("matches nothing in an empty index", () => {
    expect(searchMap(EMPTY_MAP_SEARCH_INDEX, "plan")).toEqual({ features: [], charts: [] });
  });
});
