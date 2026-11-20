import type { Page } from "@playwright/test";

/**
 * Canned snapshots of the Feature map generation run. A run needs an Agent,
 * so a spec that looks at a run's review answers the run endpoint with one of
 * these. They name no Feature of the wiki under test: every entry is the
 * proposal's own.
 */

export const NOW = "2026-11-18T09:30:00.000Z";
export const RUN = {
  projectPath: "",
  phase: "complete",
  agent: { id: "claude", model: "opus", effort: "high" },
  startedAt: NOW,
  updatedAt: NOW,
  lastActivityAt: NOW,
  heartbeatAt: NOW,
  usage: { calls: 2, promptTokens: 41200, outputTokens: 6300, measuredCalls: 2 },
};

const EMPTY_DRAFT = {
  appScope: "",
  checkedScope: [],
  unknowns: [],
  featureDomains: [],
  features: [],
  removedFeatures: [],
  removedFeatureDomains: [],
};

export const ADDED = {
  kind: "added",
  item: "new:review-a-pull-request",
  name: "Review a pull request against the wiki",
  userGoal: "See which Pages a change touches before it is merged.",
  domain: "Keeping the wiki true",
  evidence: ["src/lib/wiki/freshness/impact.ts#planImpact", "src/cli/pr.ts#runPr"],
  links: ["Page to write: How a pull request is checked against the wiki."],
  stateChart: "applicable. The reviewer waits while the range is read.",
  replaces: [],
};

/** Answer the map generation run's read with a proposal that waits for its review. */
export async function proposalWaiting(page: Page, features: unknown[], featureDomains: unknown[]): Promise<void> {
  await page.route("**/api/feature-map/generate", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: {
            run: {
              ...RUN,
              id: "feature-map-generation-1",
              trigger: "discovery",
              step: "review",
              baseRevision: "sha256:shown",
              collected: { checked: ["README.md"], limits: [] },
              proposal: {
                draft: EMPTY_DRAFT,
                addedFeatures: ["review-a-pull-request"],
                judgments: [],
                corrections: [],
                droppedReferences: [
                  { feature: "Export the wiki", reference: "src/cli/export.ts#runExport", reason: "No such file." },
                ],
                droppedFeatures: [
                  { key: "export", name: "Export the wiki", reason: "None of its References resolves." },
                ],
                chartBudget: { limit: 3, proposed: 1, deferred: [] },
                diff: {
                  features,
                  featureDomains,
                  appScope: null,
                  checkedScope: { added: ["src/cli"], removed: [] },
                  unknowns: { added: ["Whether the review runs in CI."], removed: [] },
                },
              },
            },
          },
        })
      : route.continue(),
  );
}

export const CHANGED = {
  kind: "changed",
  item: "feature:01M7GY2WAT0000000000000001",
  featureId: "01M7GY2WAT0000000000000001",
  name: "Check freshness from a terminal",
  fields: [
    {
      field: "State chart",
      before: "undetermined. Its steps were not examined.",
      after: "not-applicable. One command prints one report.",
    },
  ],
  evidence: { added: ["src/cli/sweep.ts#runSweep"], removed: [] },
  reverified: false,
  links: { added: [], removed: [] },
};

export const REMOVED = {
  kind: "removed",
  item: "feature:01M7GY2WAT0000000000000002",
  featureId: "01M7GY2WAT0000000000000002",
  name: "Browse the knowledge graph",
  how: "split",
  successors: ["Read the Feature map", "Follow a Page's links"],
};

export const ADDED_DOMAIN = { kind: "added", name: "Keeping the wiki true", parent: null };
