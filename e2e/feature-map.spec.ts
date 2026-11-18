import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADDED, ADDED_DOMAIN, CHANGED, proposalWaiting, REMOVED } from "./generation-fixtures";
import {
  blockingViolations,
  FIRST_RENDER_TIMEOUT_MS,
  openPalette,
  projectUrl,
  sidewaysOverflow,
  urlEnding,
} from "./helpers";

/**
 * Journey 5 — read the app Feature by Feature. The Feature map is the default
 * entry: from it a reader reaches a Feature, the State chart and the Pages
 * behind it, and comes back to the same place on the map.
 *
 * The map under test is the one the repository commits, so nothing here names
 * a Feature, a chart or a Page. A journey takes the first Feature that links
 * a State chart, and reads every name it needs off the screen.
 */

/** A Feature row on the map: a link to `/wiki/features/<slug>--<id>`, and not a Feature domain's toggle. */
const FEATURE_LINK = "a[href*='/wiki/features/']";

/**
 * A Feature row that links a State chart. Found by what the row is, never by
 * the words "State chart": a Feature's own name or goal may hold them.
 */
const FEATURE_WITH_CHART = `${FEATURE_LINK}[data-links-state-chart]`;

const featureMap = (page: Page) => page.getByRole("region", { name: "Feature map" });
const stateChart = (page: Page) => page.getByRole("region", { name: "State chart" });
const selectedFeature = (page: Page) => featureMap(page).locator("[data-selected-feature]");

/**
 * Open the first Feature on the map that links a State chart, and return its
 * URL and its name as the screen shows them.
 */
async function openFeatureWithChart(page: Page): Promise<{ href: string; name: string }> {
  await page.goto(await projectUrl(page, "/wiki/features"));
  const row = featureMap(page).locator(FEATURE_WITH_CHART).first();
  const href = (await row.getAttribute("href"))!;
  await row.click();
  await expect(page).toHaveURL(urlEnding(href));
  const title = selectedFeature(page).getByRole("heading", { level: 3 });
  await expect(title).toBeVisible();
  return { href, name: await title.innerText() };
}

/** Follow the selected Feature's first State chart link and wait for the chart. */
async function openItsChart(page: Page): Promise<Locator> {
  await selectedFeature(page).locator("a[href*='/chart/']").first().click();
  const chart = stateChart(page);
  await expect(chart.getByRole("heading", { level: 1 })).toBeVisible({
    timeout: FIRST_RENDER_TIMEOUT_MS,
  });
  return chart;
}

test("the app opens on the Feature map of the default project", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveURL(/\/wiki\/features$/);
  const map = featureMap(page);
  await expect(map.getByRole("heading", { level: 1 })).toHaveText("Feature map");
  // Feature domains as headings, each with Features under it.
  expect(await map.getByRole("heading", { level: 2 }).count()).toBeGreaterThan(0);
  expect(await map.locator(FEATURE_LINK).count()).toBeGreaterThan(0);
  // The sidebar lists it, and marks it as where the reader is.
  await expect(page.locator("#wiki-navigation").getByRole("link", { name: "Feature map" })).toBeVisible();
});

test("a Feature leads to its State chart and back to its place on the map", async ({ page }) => {
  const feature = await openFeatureWithChart(page);
  await expect(selectedFeature(page)).toBeInViewport();

  const chart = await openItsChart(page);
  // One chart, one URL: the Feature is carried as the way back and is no part of the path.
  await expect(page).toHaveURL(/\/chart\/[a-z0-9-]+\?feature=[0-9A-Z]{26}$/);
  await expect(chart.getByRole("table")).toBeVisible();
  // The drawing arrives from the same model as the table.
  await expect(chart.locator("figure svg").first()).toBeVisible();

  await chart.getByRole("link", { name: `Back to ${feature.name}` }).click();

  await expect(page).toHaveURL(urlEnding(feature.href));
  await expect(selectedFeature(page).getByRole("heading", { level: 3 })).toHaveText(feature.name);
  await expect(selectedFeature(page)).toBeInViewport();
});

test("an evidence name on a Feature and on a transition opens the cited source", async ({ page }) => {
  await openFeatureWithChart(page);
  const source = page.getByRole("dialog");

  // A piece of the Feature's Map evidence opens the window a Citation opens.
  await selectedFeature(page).getByRole("button", { name: /^Open the source of / }).first().click();
  await expect(source).toBeVisible();
  await expect(source.getByText(/^lines \d+–\d+ of \d+/)).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await page.keyboard.press("Escape");
  await expect(source).toBeHidden();

  // So does an evidence key of a transition.
  const chart = await openItsChart(page);
  await chart.getByRole("table").getByRole("button", { name: /^Open the source of / }).first().click();
  await expect(source).toBeVisible();
  await expect(source.getByText(/^lines \d+–\d+ of \d+/)).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await page.keyboard.press("Escape");
  await expect(source).toBeHidden();
});

test("the Feature map carries the action that grows it", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  // The run it starts calls an Agent, so the journey stops at the action.
  const action = featureMap(page).locator("[data-map-generation]");
  await expect(action).toBeVisible();
  await expect(action.getByRole("heading", { level: 2 })).toBeVisible();
  await expect(action.getByRole("button").first()).toBeVisible();
});

test("a Feature leads to a Page, and the Page leads back to it", async ({ page }) => {
  const feature = await openFeatureWithChart(page);

  await selectedFeature(page).locator("a[href*='?feature=']:not([href*='/chart/'])").first().click();
  await expect(page.locator("article")).toBeAttached({ timeout: FIRST_RENDER_TIMEOUT_MS });
  const related = page.getByRole("region", { name: "Related Features" });
  await expect(related).toBeVisible();

  await related.getByRole("link", { name: `Back to ${feature.name}` }).click();

  await expect(page).toHaveURL(urlEnding(feature.href));
  await expect(selectedFeature(page)).toBeInViewport();

  // The browser's own back button returns to the Page, and forward to the Feature.
  await page.goBack();
  await expect(page.locator("article")).toBeAttached({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await page.goForward();
  await expect(selectedFeature(page).getByRole("heading", { level: 3 })).toHaveText(feature.name);
});

test("a Page reached without a Feature still lists the Features it explains", async ({ page }) => {
  await openFeatureWithChart(page);
  const chart = await openItsChart(page);
  // The owner Page, opened as a search result or a bookmark would open it: no return context.
  const ownerHref = (await chart.getByRole("link", { name: /^Owner Page/ }).getAttribute("href"))!;
  await page.goto(ownerHref.replace(/\?.*$/, ""));

  const related = page.getByRole("region", { name: "Related Features" });
  await expect(related).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await expect(related.getByRole("link", { name: /^Back to/ })).toHaveCount(0);
  const first = related.locator(FEATURE_LINK).first();
  const href = (await first.getAttribute("href"))!;
  const name = await first.innerText();
  await first.click();

  await expect(page).toHaveURL(urlEnding(href));
  await expect(selectedFeature(page).getByRole("heading", { level: 3 })).toHaveText(name);
});

test("a State chart URL marks the state it names, and says so when it names none", async ({ page }) => {
  await openFeatureWithChart(page);
  const chart = await openItsChart(page);
  const chartUrl = page.url().replace(/\?.*$/, "");
  const stateId = (await chart.locator("li[id^='state-']").nth(1).getAttribute("id"))!.replace(
    /^state-/,
    "",
  );

  await page.goto(`${chartUrl}?state=${stateId}`);
  const focused = stateChart(page).locator("[aria-current='true']");
  await expect(focused).toHaveAttribute("id", `state-${stateId}`, {
    timeout: FIRST_RENDER_TIMEOUT_MS,
  });
  await expect(focused).toBeInViewport();

  await page.goto(`${chartUrl}?state=no-such-state`);
  await expect(stateChart(page).getByRole("status")).toContainText("no-such-state", {
    timeout: FIRST_RENDER_TIMEOUT_MS,
  });
  await expect(stateChart(page).locator("[aria-current='true']")).toHaveCount(0);
  // The chart itself is still all there.
  await expect(stateChart(page).getByRole("table")).toBeVisible();
});

test("search lands on a Feature, and narrows to one kind", async ({ page }) => {
  const feature = await openFeatureWithChart(page);
  await page.goto(await projectUrl(page, "/wiki/plan"));

  const palette = await openPalette(page);
  await palette.locator("input").fill(feature.name);
  const row = palette.locator("button[data-row-kind='feature']", { hasText: feature.name }).first();
  await expect(row).toBeVisible();
  // Its kind is written on the row.
  await expect(row).toContainText("Feature");

  await palette.getByRole("button", { name: "Pages", exact: true }).click();
  await expect(palette.locator("button[data-row-kind='feature']")).toHaveCount(0);
  await palette.getByRole("button", { name: "Features", exact: true }).click();
  await expect(palette.locator("button[data-row-kind]:not([data-row-kind='feature'])")).toHaveCount(0);

  await row.click();
  await expect(page).toHaveURL(urlEnding(feature.href));
  await expect(selectedFeature(page).getByRole("heading", { level: 3 })).toHaveText(feature.name);
});

test("search lands on the transition of a State chart whose event matched", async ({ page }) => {
  await openFeatureWithChart(page);
  const chart = await openItsChart(page);
  // The first transition's event, as the table words it: the cell's first line.
  const event = (await chart.locator("tbody tr").first().locator("td").nth(1).innerText())
    .split("\n")[0]!
    .trim();
  await page.goto(await projectUrl(page, "/wiki/plan"));

  const palette = await openPalette(page);
  await palette.locator("input").fill(event);
  const row = palette.locator("button[data-row-kind='state-chart']").first();
  await expect(row).toContainText("State chart");
  await row.click();

  await expect(page).toHaveURL(/\/chart\/[a-z0-9-]+\?transition=[a-z0-9-]+$/);
  const focused = stateChart(page).locator("tr[aria-current='true']");
  await expect(focused).toContainText(event, { timeout: FIRST_RENDER_TIMEOUT_MS });
  await expect(focused).toBeInViewport();
});

test("a Feature can be opened and read with the keyboard alone", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  const row = featureMap(page).locator(FEATURE_LINK).first();
  await row.focus();
  await page.keyboard.press("Enter");

  // Focus lands on the Feature that opened, so the next Tab is inside it.
  const title = selectedFeature(page).getByRole("heading", { level: 3 });
  await expect(title).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(selectedFeature(page).getByRole("link", { name: /^Close / })).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/wiki\/features$/);
  await expect(selectedFeature(page)).toHaveCount(0);
});

test("a Feature id the map does not hold says the Feature moved or was removed", async ({ page }) => {
  // A well-formed id that names nothing.
  const unknownId = `01M7${"Z".repeat(22)}`;
  await page.goto(await projectUrl(page, `/wiki/features/gone--${unknownId}`));

  await expect(featureMap(page).getByRole("status")).toContainText("moved or was removed");
  await expect(selectedFeature(page)).toHaveCount(0);
  // The map is still there to pick from.
  expect(await featureMap(page).locator(FEATURE_LINK).count()).toBeGreaterThan(0);
});

test("no serious accessibility violations on a Feature and its State chart", async ({ page }) => {
  await openFeatureWithChart(page);
  expect(await blockingViolations(page)).toEqual([]);

  const chart = await openItsChart(page);
  await expect(chart.locator("figure svg").first()).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
});

test("the Feature map and the State chart pass the scan in the dark theme too", async ({ page }) => {
  // Scoped to the two views: the rest of the app is scanned in the light
  // theme only (axe.spec.ts), and what it does in the dark is not theirs.
  await page.emulateMedia({ colorScheme: "dark" });
  await openFeatureWithChart(page);
  await expect(page.locator("html")).toHaveClass(/dark/);
  expect(await blockingViolations(page, "[role=region][aria-label='Feature map']")).toEqual([]);

  const chart = await openItsChart(page);
  await expect(chart.locator("figure svg").first()).toBeVisible();
  expect(await blockingViolations(page, "[role=region][aria-label='State chart']")).toEqual([]);
});

test("the Feature map, a Feature and a State chart fit a 320px screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(featureMap(page).getByRole("heading", { level: 1 })).toBeVisible();
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);

  const row = featureMap(page).locator(FEATURE_WITH_CHART).first();
  await row.click();
  await expect(selectedFeature(page).getByRole("heading", { level: 3 })).toBeVisible();
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);

  await openItsChart(page);
  // The transition table is wider than the screen and scrolls inside its own box.
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
});

test("a proposal under review can be read and trimmed with the keyboard, in both themes and at 320px", async ({ page }) => {
  // A run needs an Agent, so the review is shown from a canned snapshot of the run.
  await proposalWaiting(page, [ADDED, CHANGED, REMOVED], [ADDED_DOMAIN]);
  const review = page.locator("[data-map-generation='review']");
  const scope = "[data-map-generation='review']";

  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(review.getByRole("heading", { name: "Review the proposal" })).toBeVisible({
    timeout: FIRST_RENDER_TIMEOUT_MS,
  });
  expect(await blockingViolations(page, scope)).toEqual([]);

  // Each item is a checkbox the keyboard reaches and toggles.
  const items = review.getByRole("checkbox");
  await expect(items).toHaveCount(3);
  await items.first().focus();
  await page.keyboard.press("Space");
  await expect(items.first()).not.toBeChecked();
  await expect(review.getByRole("button", { name: /^Approve/ })).toBeEnabled();

  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(review.getByRole("heading", { name: "Review the proposal" })).toBeVisible({
    timeout: FIRST_RENDER_TIMEOUT_MS,
  });
  expect(await blockingViolations(page, scope)).toEqual([]);

  await page.setViewportSize({ width: 320, height: 720 });
  await expect(review.getByRole("heading", { name: "Review the proposal" })).toBeVisible();
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
});
