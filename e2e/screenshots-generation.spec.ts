import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ChartEnhancementSnapshot } from "../src/lib/wiki/map-generation/chart-enhancement";
import { ADDED, ADDED_DOMAIN, CHANGED, NOW, proposalWaiting, REMOVED, RUN } from "./generation-fixtures";
import { openFeatureWithChart, projectUrl, selectedFeature, wikiDirUnderTest } from "./helpers";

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
  await proposalWaiting(page, [ADDED, CHANGED, REMOVED], [ADDED_DOMAIN]);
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
  const chartId = "one-page-generation-run";
  const after = [
    before,
    "The chart below shows the run as the maintainer sees it.",
    "",
    "<StateChart",
    "  model={{",
    "    version: 1,",
    `    id: "${chartId}",`,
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
              phase: "complete",
              target: { ...target, kind: "add", chartId },
              step: "review",
              expectation: { projectId: null, mapRevision: "sha256:shown" },
              proposal: {
                slug: "stub-page-generation", title: "Page generation", before, after, pageRevision: "shown",
                chart: {
                  chartId,
                  fields: [],
                  states: [{ id: "form", change: "added" }, { id: "writing", change: "added" }],
                  transitions: [{ id: "submit", change: "added" }],
                },
              },
            } satisfies ChartEnhancementSnapshot,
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
  await openFeatureWithChart(page);
  const detail = selectedFeature(page);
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
