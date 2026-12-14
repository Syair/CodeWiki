import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  FEATURE_LINK,
  featureList,
  featureMap,
  featureTitle,
  panelTitle,
  openFeatureWithChart as walkToFeatureWithChart,
  openFirstPageWhere,
  projectUrl,
  sidewaysOverflow,
  urlEnding,
  wikiDirUnderTest,
  WIKI_LINK,
} from "./helpers";

/**
 * Screenshots of the surfaces this branch changed, for visual review.
 *
 * Not assertions — these exist so a UI change can be *looked* at rather than
 * described, which a diff of Tailwind classes cannot do. Skipped unless
 * `CODEWIKI_SHOTS` is set, so the normal suite stays fast and does not write
 * files.
 *
 *   CODEWIKI_SHOTS=1 pnpm test:e2e e2e/screenshots.spec.ts
 */
test.skip(!process.env.CODEWIKI_SHOTS, "set CODEWIKI_SHOTS=1 to capture");

const shot = (name: string) => `screenshots/${name}.png`;

test("phone: content, drawer closed", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /browse wiki/i })).toBeVisible();
  await page.screenshot({ path: shot("phone-01-reader"), fullPage: false });
});

test("phone: navigation drawer open", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await page.getByRole("button", { name: /browse wiki/i }).click();
  await expect(page.locator("#wiki-navigation")).toBeVisible();
  await page.screenshot({ path: shot("phone-02-drawer") });
});

test("320px: header does not overflow", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /browse wiki/i })).toBeVisible();
  await page.screenshot({ path: shot("phone-03-320-header"), clip: { x: 0, y: 0, width: 320, height: 120 } });
});

test("desktop: reader with the skip link focused", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/plan"));
  const skip = page.getByRole("link", { name: "Skip to main content" });
  // Retry the Tab until it lands: pressing it the instant a route paints races
  // hydration, and this spec only needs the focused state on screen.
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(skip).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.screenshot({
    path: shot("desktop-01-skip-link"),
    clip: { x: 0, y: 0, width: 1280, height: 160 },
  });
});

test("desktop: reader, cross-links and the On this page rail", async ({ page }) => {
  // Whichever Page leads the forest and has cross-links and a rail to show.
  await openFirstPageWhere(
    page,
    async (article) =>
      (await article.locator(WIKI_LINK).count()) > 0 &&
      (await page.locator("aside a[href^='#']").count()) > 0,
  );
  await expect(page.locator("main h1").first()).toBeVisible();
  await page.screenshot({ path: shot("desktop-02-reader") });
});

test("desktop: project switcher add-project form", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /switch project/i }).click();
  await page.getByRole("button", { name: /add project/i }).click();
  await expect(page.getByLabel(/codebase path/i)).toBeVisible();
  await page.screenshot({ path: shot("desktop-04-add-project"), clip: { x: 880, y: 0, width: 400, height: 520 } });
});

/**
 * The registered projects' names and checkout paths: the suite reads the
 * machine's own registry (COD-244), and a shot that goes into a public PR
 * must not show them.
 */
const registeredPaths = (page: Page) =>
  page.locator("[aria-label^='Switch project'] ~ div :is(ul, ul .font-mono)");

for (const scheme of ["light", "dark"] as const) {
  test(`desktop: project switcher with the Workspace entry, ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    await page.getByRole("button", { name: /switch project/i }).click();
    await expect(page.getByRole("link", { name: "Workspace", exact: true })).toBeVisible();
    await page.screenshot({
      path: shot(`desktop-04b-switcher-workspace-${scheme}`),
      clip: { x: 0, y: 0, width: 1280, height: 400 },
      mask: [registeredPaths(page)],
    });
  });
}

test("phone: project switcher with the Workspace entry", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await page.getByRole("button", { name: /switch project/i }).click();
  await expect(page.getByRole("link", { name: "Workspace", exact: true })).toBeVisible();
  await page.screenshot({ path: shot("phone-04-switcher-workspace"), mask: [registeredPaths(page)] });
});

test("desktop: coverage map node with a focus ring", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/coverage/map"));
  const node = page.locator("svg g[role=button]").first();
  await expect(node).toBeVisible({ timeout: 60_000 });
  await node.focus();
  await page.screenshot({ path: shot("desktop-05-map-focus") });
});

test("desktop: palette with prose matches", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Search wiki" }).click();
  const palette = page.locator(
    "[role=dialog][aria-label='Search the wiki']",
  );
  await expect(palette.locator("input")).toBeFocused();
  await palette.locator("input").fill("stale reference ratio");
  await expect(palette.locator("button[data-hit-field='body']").first()).toBeVisible();
  await page.screenshot({
    path: shot("desktop-06-palette-prose"),
    clip: { x: 320, y: 90, width: 640, height: 420 },
  });
});

/** The first Feature on the map that links a State chart, selected inside its Feature domain. */
async function openFeatureWithChart(page: import("@playwright/test").Page) {
  const feature = await walkToFeatureWithChart(page);
  return { map: featureMap(page), ...feature };
}

test("desktop: the Feature map, its first level", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(page.getByRole("heading", { level: 1, name: "Feature map" })).toBeVisible();
  await page.screenshot({ path: shot("desktop-07-feature-map") });
});

test("desktop: a Feature domain opened in place, the second level", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const { domainHref } = await openFeatureWithChart(page);
  await page.goto(domainHref);
  await expect(panelTitle(page)).toBeVisible();
  await page.screenshot({ path: shot("desktop-07b-feature-domain") });
});

test("desktop: a Feature selected inside its Feature domain, the last level", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openFeatureWithChart(page);
  await page.screenshot({ path: shot("desktop-08-feature") });
});

for (const scheme of ["light", "dark"] as const) {
  test(`desktop: a Feature's hand-overs, ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1440, height: 1000 });
    const map = JSON.parse(await readFile(join(await wikiDirUnderTest(page.request), "feature-map.json"), "utf8")) as {
      features: { featureId: string; handsOverTo?: unknown[] }[];
    };
    const from = map.features.find((feature) => (feature.handsOverTo ?? []).length > 0)!;
    await page.goto(await projectUrl(page, "/wiki/features?view=list"));
    await page.locator(`[data-feature-list] a[href*='${from.featureId}']`).first().click();
    const handOvers = page.getByRole("region", { name: "Hand-overs" });
    await expect(handOvers.locator("a[data-hand-over]").first()).toBeVisible();
    await handOvers.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot(`desktop-08c-hand-overs-${scheme}`) });
  });
}

test("desktop: the overview of every hand-over, and a path lit through one Feature", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.goto(await projectUrl(page, "/wiki/features?view=overview"));
  const overview = featureMap(page).locator("[data-overview]");
  await expect(overview.locator("[data-frame]").first()).toBeVisible();
  await overview.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot("desktop-07c-overview") });
  await overview.locator("[data-flow-diagram] a[data-feature-id]").nth(4).click();
  await expect(page.locator("#detail-title")).toBeVisible();
  await overview.locator("[data-flow-diagram]").scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot("desktop-07d-overview-path") });
});

test("desktop: the Feature map as a list", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(await projectUrl(page, "/wiki/features?view=list"));
  await expect(featureList(page)).toBeVisible();
  await page.screenshot({ path: shot("desktop-08b-feature-list") });
});

test("desktop: a State chart with a focused state", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  const { map } = await openFeatureWithChart(page);
  await map.locator("[data-selected-feature] a[href*='/chart/']").first().click();
  const chart = page.getByRole("region", { name: "State chart" });
  await expect(chart.locator("figure svg").first()).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: shot("desktop-09-state-chart") });

  const stateId = (await chart.locator("li[id^='state-']").nth(3).getAttribute("id"))!.replace(/^state-/, "");
  await page.goto(`${page.url().replace(/\?.*$/, "")}?state=${stateId}`);
  await expect(chart.locator("li[aria-current='true']")).toBeInViewport({ timeout: 60_000 });
  await page.screenshot({ path: shot("desktop-10-state-chart-focus") });
});

test("desktop: a Page's Related Features", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { map } = await openFeatureWithChart(page);
  await map.locator("[data-selected-feature] a[href*='?feature=']:not([href*='/chart/'])").first().click();
  await expect(page.locator("[data-related-features]")).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: shot("desktop-11-related-features") });
});

test("desktop: palette with a Feature and a State chart", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(await projectUrl(page, "/wiki/features"));
  await page.getByRole("button", { name: "Search wiki" }).click();
  const palette = page.locator("[role=dialog][aria-label='Search the wiki']");
  await palette.locator("input").fill("cancel");
  await expect(palette.locator("button[data-row-kind='state-chart']").first()).toBeVisible();
  await page.waitForTimeout(600);
  await page.screenshot({ path: shot("desktop-12-palette-kinds"), clip: { x: 320, y: 90, width: 640, height: 600 } });
});

test("phone: a Feature at 320px, dark", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 320, height: 720 });
  // At this width the list is the way into a Feature. The domain diagram is hidden.
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(featureList(page)).toBeVisible();
  const link = featureList(page).locator(`${FEATURE_LINK}[data-links-state-chart]`).first();
  const href = (await link.getAttribute("href"))!;
  await link.click();
  await expect(page).toHaveURL(urlEnding(href));
  await expect(featureTitle(page)).toBeVisible();
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: shot("phone-04-feature-320-dark") });
});
