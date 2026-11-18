import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { projectUrl } from "./helpers";

/**
 * Screenshots of Feature map generation, review and binding, for visual
 * review. Like `screenshots.spec.ts`, these assert nothing and are skipped
 * unless `CODEWIKI_SHOTS` is set.
 *
 * A run needs an Agent, so its states are shown from a canned snapshot of the
 * run endpoint. The map, the Feature and the Pages around it are the ones the
 * repository commits.
 *
 *   CODEWIKI_SHOTS=1 pnpm test:e2e e2e/screenshots-generation.spec.ts
 */
test.skip(!process.env.CODEWIKI_SHOTS, "set CODEWIKI_SHOTS=1 to capture");

const shot = (name: string) => `screenshots/${name}.png`;

const NOW = "2026-11-18T09:30:00.000Z";
const RUN = {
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

const ADDED = {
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
async function proposalWaiting(page: Page, features: unknown[], featureDomains: unknown[]): Promise<void> {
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

/**
 * The wiki dir of the project the app shows. The registry decides it, and on
 * a machine that already has one it need not be this checkout.
 */
async function wikiDirUnderTest(request: APIRequestContext): Promise<string> {
  const registry = (await (await request.get("/api/projects")).json()) as {
    projects: { path: string; effectiveWikiDir: string }[];
    currentPath: string | null;
  };
  const current = registry.projects.find((project) => project.path === registry.currentPath);
  if (!current) throw new Error("the app shows no project");
  return current.effectiveWikiDir;
}

/** The first Feature of the map under test that waits for a State chart and links a Page. */
async function featureWaitingForChart(
  wikiDir: string,
): Promise<{ featureId: string; description: string; pageId: string }> {
  const map = JSON.parse(await readFile(join(wikiDir, "feature-map.json"), "utf8")) as {
    features: {
      featureId: string;
      pages: { state: string; pageId?: string }[];
      stateCharts: { links?: { state: string; description?: string }[] };
    }[];
  };
  for (const feature of map.features) {
    const pending = feature.stateCharts.links?.find((link) => link.state === "pending");
    const linked = feature.pages.find((link) => link.state === "linked");
    if (pending?.description && linked?.pageId) {
      return { featureId: feature.featureId, description: pending.description, pageId: linked.pageId };
    }
  }
  throw new Error("the Feature map under test has no Feature waiting for a State chart");
}

test("desktop: a Feature map proposal reviewed as a diff", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1500 });
  await proposalWaiting(
    page,
    [
      ADDED,
      {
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
      },
      {
        kind: "removed",
        item: "feature:01M7GY2WAT0000000000000002",
        featureId: "01M7GY2WAT0000000000000002",
        name: "Browse the knowledge graph",
        how: "split",
        successors: ["Read the Feature map", "Follow a Page's links"],
      },
    ],
    [{ kind: "added", name: "Keeping the wiki true", parent: null }],
  );
  await page.goto(await projectUrl(page, "/wiki/features"));
  const panel = page.locator("[data-map-generation='review']");
  await expect(panel.getByRole("heading", { name: "Review the proposal" })).toBeVisible({ timeout: 60_000 });
  await panel.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: shot("desktop-13-map-proposal-diff") });
});

test("desktop: the Feature map's own action, with no run", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(await projectUrl(page, "/wiki/features"));
  const panel = page.locator("[data-map-generation='idle']");
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot("desktop-18-map-action") });
});

test("desktop: a Feature with a pending chart, its enhancement reviewed as a diff", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  const target = await featureWaitingForChart(await wikiDirUnderTest(request));
  const before = [
    "# Page generation",
    "",
    "What a maintainer sees while one Page is written.",
    "",
    "## The run",
    "",
    "The run starts when the topic is submitted.",
    "",
  ].join("\n");
  const after = [
    before,
    "The chart below shows the run as the maintainer sees it.",
    "",
    "<StateChart",
    "  model={{",
    "    version: 1,",
    '    id: "one-page-generation-run",',
    '    actor: "Maintainer in the web app",',
    '    task: "Generate one Page",',
    '    initial: "form",',
    "    ...",
    "  }}",
    "/>",
    "",
  ].join("\n");
  await page.route("**/api/feature-map/enhance", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: {
            run: {
              ...RUN,
              id: "state-chart-enhancement-1",
              target: { ...target, chartId: "one-page-generation-run" },
              step: "review",
              expectation: { projectId: null, mapRevision: "sha256:shown" },
              proposal: { slug: "page-generation", title: "Page generation", before, after, pageRevision: "shown" },
            },
          },
        })
      : route.continue(),
  );
  await page.goto(await projectUrl(page, `/wiki/features/f--${target.featureId}`));
  const detail = page.locator("[data-selected-feature]");
  await expect(detail.locator("[data-chart-enhancement-review]")).toBeVisible({ timeout: 60_000 });
  await detail.scrollIntoViewIfNeeded();
  await detail.screenshot({ path: shot("desktop-14-feature-enhancement-diff") });
});

test("desktop: the source a piece of Map evidence names", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(await projectUrl(page, "/wiki/features"));
  const map = page.getByRole("region", { name: "Feature map" });
  await map.locator("a[href*='/wiki/features/']", { hasText: "State chart" }).first().click();
  const detail = map.locator("[data-selected-feature]");
  await expect(detail.getByRole("heading", { level: 3 })).toBeVisible();
  await detail.getByRole("button", { name: /^Open the source of / }).first().click();
  const source = page.getByRole("dialog");
  await expect(source.getByText(/^lines \d+–\d+ of \d+/)).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: shot("desktop-15-evidence-source") });
});

test("desktop: a binding that failed, on its Feature", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const wikiDir = await wikiDirUnderTest(request);
  const target = await featureWaitingForChart(wikiDir);
  // Machine-local state CodeWiki records when a binding is refused; removed again below.
  const store = join(wikiDir, ".cache", "feature-bindings.json");
  await mkdir(join(wikiDir, ".cache"), { recursive: true });
  await writeFile(
    store,
    JSON.stringify({
      version: 1,
      failed: [
        {
          id: "screenshot-binding",
          featureId: target.featureId,
          slug: "page-generation-run",
          linkPage: true,
          projectId: null,
          code: "map-changed",
          message:
            "The Feature map changed since this run started. Nothing was bound, and nothing was merged. " +
            "The link stays pending, and the Page is as it was published.",
          failedAt: NOW,
        },
      ],
    }),
    "utf8",
  );
  try {
    await page.goto(await projectUrl(page, `/wiki/features/f--${target.featureId}`));
    const detail = page.locator("[data-selected-feature]");
    await expect(detail.getByRole("button", { name: "Retry binding" })).toBeVisible({ timeout: 60_000 });
    await detail.scrollIntoViewIfNeeded();
    await detail.screenshot({ path: shot("desktop-16-failed-binding") });
  } finally {
    await rm(store, { force: true });
  }
});

test("desktop: a wiki with no Feature map offers to generate one", async ({ page, playwright, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const projectId = `01M7E2E${"0".repeat(18)}S`;
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-shot-project-")));
  await mkdir(join(dir, ".codewiki"), { recursive: true });
  await writeFile(join(dir, ".codewiki", "policy.json"), JSON.stringify({ project: { id: projectId } }), "utf8");
  const api = await playwright.request.newContext({ baseURL });
  const headers = { Origin: baseURL! };
  const before = (await (await api.get("/api/projects")).json()) as { currentPath: string | null };
  try {
    expect((await api.post("/api/projects", { data: { path: dir }, headers })).ok()).toBe(true);
    await page.goto(`/p/${projectId}/wiki/features`);
    await expect(page.getByRole("button", { name: "Generate the Feature map" })).toBeVisible({ timeout: 60_000 });
    await page.screenshot({ path: shot("desktop-17-no-feature-map") });
  } finally {
    await api.delete("/api/projects", { data: { path: dir }, headers });
    if (before.currentPath) {
      await api.post("/api/projects/current", { data: { path: before.currentPath }, headers });
    }
    await api.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("phone: the proposal review at 320px, dark", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 320, height: 900 });
  await proposalWaiting(page, [{ ...ADDED, domain: null }], []);
  await page.goto(await projectUrl(page, "/wiki/features"));
  const panel = page.locator("[data-map-generation='review']");
  await expect(panel.getByRole("heading", { name: "Review the proposal" })).toBeVisible({ timeout: 60_000 });
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot("phone-05-proposal-320-dark") });
});
