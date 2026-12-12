/**
 * A small Feature map for tests: one nested Feature domain, a Feature in no
 * Feature domain, and every state a Page link and a State chart link can be
 * in. Parsed through the schema, so it is a map the loader would accept.
 */

import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import { newFeatureDomainId, newFeatureId, newFeatureMapId, type FeatureDomainId } from "@/lib/wiki/feature-map/id";
import { FeatureMapSchema, type Feature, type FeatureMap } from "@/lib/wiki/feature-map/schema";

export type FeatureMapFixture = {
  map: FeatureMap;
  domains: { growing: FeatureDomainId; planning: FeatureDomainId; reading: FeatureDomainId };
  pages: { plan: PageId; chartOwner: PageId; reader: PageId; deleted: PageId };
  features: { build: Feature; plan: Feature; regenerate: Feature; read: Feature; stray: Feature };
};

export const FIXTURE_CHART_ID = "planning-run";

/** What a hand-made Feature links. A Feature cites `src/<name>.ts` unless `files` says otherwise. */
export type TestLinks = {
  pages?: Feature["pages"];
  charts?: { ownerPageId: PageId; chartId: string }[];
  files?: string[];
  domainId?: FeatureDomainId | null;
};

/** A Feature for a test that needs a map of its own shape. */
export function testFeature(name: string, links: TestLinks = {}): Feature {
  return {
    featureId: newFeatureId(),
    name,
    userGoal: `Goal of ${name}.`,
    actor: "A maintainer",
    expectedOutcome: `Outcome of ${name}.`,
    boundary: `Boundary of ${name}.`,
    nonGoals: [],
    domainId: links.domainId ?? null,
    evidence: (links.files ?? [`src/${name}.ts`]).map((path) => ({
      reference: { kind: "file", path },
      capture: { state: "uncaptured" },
    })),
    pages: links.pages ?? [],
    stateCharts: links.charts
      ? {
          applicability: "applicable",
          reason: "It moves through screens.",
          links: links.charts.map((chart) => ({ state: "linked", ...chart })),
        }
      : { applicability: "not-applicable", reason: "One step." },
    handsOverTo: [],
  };
}

/** A valid map of `features`, parsed through the schema. */
export function testMap(features: Feature[], featureDomains: FeatureMap["featureDomains"] = []): FeatureMap {
  return FeatureMapSchema.parse({
    schemaVersion: 4,
    mapId: newFeatureMapId(),
    appScope: "An app.",
    checkedScope: [],
    unknowns: [],
    featureDomains,
    features,
    retiredFeatures: [],
  } satisfies FeatureMap);
}

export function featureMapFixture(): FeatureMapFixture {
  const domains = {
    growing: newFeatureDomainId(),
    planning: newFeatureDomainId(),
    reading: newFeatureDomainId(),
  };
  const pages = {
    plan: newPageId(),
    chartOwner: newPageId(),
    reader: newPageId(),
    deleted: newPageId(),
  };

  const feature = (
    name: string,
    domainId: FeatureDomainId | null,
    links: Pick<Feature, "pages" | "stateCharts">,
    evidence: Feature["evidence"] = [
      { reference: { kind: "file", path: `src/${name}.ts` }, capture: { state: "uncaptured" } },
    ],
  ): Feature => ({
    featureId: newFeatureId(),
    name,
    userGoal: `Goal of ${name}.`,
    actor: "A maintainer",
    expectedOutcome: `Outcome of ${name}.`,
    boundary: `Boundary of ${name}.`,
    nonGoals: [],
    domainId,
    evidence,
    handsOverTo: [],
    ...links,
  });

  const chart = { state: "linked", ownerPageId: pages.chartOwner, chartId: FIXTURE_CHART_ID } as const;

  const features = {
    build: feature("Build the initial wiki", domains.planning, {
      pages: [{ state: "linked", pageId: pages.plan }],
      stateCharts: { applicability: "applicable", reason: "It moves through screens.", links: [chart] },
    }),
    plan: feature(
      "Plan the next batch",
      domains.planning,
      {
        pages: [
          { state: "linked", pageId: pages.plan },
          { state: "linked", pageId: pages.deleted },
          { state: "pending", description: "A Page on the review queue." },
        ],
        stateCharts: {
          applicability: "applicable",
          reason: "It moves through screens.",
          links: [chart, { state: "pending", description: "A chart for the review step." }],
        },
      },
      [
        {
          reference: { kind: "symbol", path: "src/plan.ts", symbol: "runBatch" },
          capture: { state: "uncaptured" },
        },
        {
          reference: { kind: "file", path: "src/outline.ts" },
          capture: {
            state: "captured",
            contentHash: "sha256:abc",
            snapshot: { commit: "0123456789abcdef0123456789abcdef01234567", clean: false },
            capturedAt: "2026-11-01T08:00:00.000Z",
          },
        },
      ],
    ),
    regenerate: feature("Regenerate a Page", domains.growing, {
      pages: [{ state: "linked", pageId: pages.reader }],
      stateCharts: { applicability: "undetermined", reason: "Its steps were not examined." },
    }),
    read: feature("Read a Page", domains.reading, {
      pages: [{ state: "linked", pageId: pages.reader }],
      stateCharts: { applicability: "not-applicable", reason: "There is nothing to wait for." },
    }),
    stray: feature("Check freshness from a terminal", null, {
      pages: [],
      stateCharts: { applicability: "not-applicable", reason: "One command, one answer." },
    }),
  };

  const map = FeatureMapSchema.parse({
    schemaVersion: 4,
    mapId: newFeatureMapId(),
    appScope: "An app that documents a codebase.",
    checkedScope: ["Every route under src/app."],
    unknowns: ["Whether the organize dialog is a Feature."],
    // The nested Feature domain is listed before its parent, as a hand-written file may list it.
    featureDomains: [
      { domainId: domains.planning, name: "Planning", parentDomainId: domains.growing },
      { domainId: domains.growing, name: "Growing the wiki", parentDomainId: null },
      { domainId: domains.reading, name: "Reading", parentDomainId: null },
    ],
    features: [features.build, features.read, features.plan, features.stray, features.regenerate],
    retiredFeatures: [],
  } satisfies FeatureMap);

  return { map, domains, pages, features };
}
