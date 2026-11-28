import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADDED, ADDED_DOMAIN, CHANGED, proposalWaiting, REMOVED } from "./generation-fixtures";
import {
  blockingViolations,
  domainCards,
  domainPanel,
  FEATURE_CARD,
  FEATURE_LINK,
  featureList,
  featureMap,
  featureTitle,
  FIRST_RENDER_TIMEOUT_MS,
  NESTED_DOMAIN_CARD,
  openFeatureWithChart,
  openPalette,
  panelTitle,
  projectUrl,
  selectedFeature,
  sidewaysOverflow,
  urlEnding,
} from "./helpers";

/**
 * Journey 5 — read the app Feature by Feature. The Feature map is the default
 * entry, a grid that opens in place: the app as its Feature domains, one
 * Feature domain opened under its card as its Features, one Feature opened
 * under its own card with what explains it and what relates to it. From a
 * Feature a reader reaches the State chart and the Pages behind it, and
 * comes back to the same level.
 *
 * The map under test is the one the repository commits, so nothing here names
 * a Feature domain, a Feature, a chart or a Page. A journey takes the first
 * card of the kind it needs, and reads every name it needs off the screen.
 */

const stateChart = (page: Page) => page.getByRole("region", { name: "State chart" });
const crumbs = (page: Page) => featureMap(page).getByRole("navigation", { name: "Levels of the Feature map" });

/** How many Features a card says it holds: the number before "Feature(s)" in its words. */
async function featuresIn(card: Locator): Promise<number> {
  return Number((await card.innerText()).match(/(\d+) Features?/)![1]);
}

/** Open the first Feature domain of the first level, and return its URL and its name. */
async function openFirstDomain(page: Page): Promise<{ href: string; name: string; features: number }> {
  await page.goto(await projectUrl(page, "/wiki/features"));
  const card = domainCards(page).first();
  const href = (await card.getAttribute("href"))!;
  const features = await featuresIn(card);
  await card.click();
  await expect(page).toHaveURL(urlEnding(href));
  await expect(panelTitle(page)).toBeVisible();
  return { href, name: await panelTitle(page).innerText(), features };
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

test("the app opens on the first level of the Feature map: its Feature domains and no Feature to open", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveURL(/\/wiki\/features$/);
  const map = featureMap(page);
  await expect(map.getByRole("heading", { level: 1 })).toHaveText("Feature map");
  expect(await domainCards(page).count()).toBeGreaterThan(0);
  // Every Feature is named on its card, and opened two levels down: the first level links none.
  await expect(map.locator(FEATURE_LINK)).toHaveCount(0);
  await expect(domainPanel(page)).toHaveCount(0);
  // The sidebar lists it, and marks it as where the reader is.
  await expect(page.locator("#wiki-navigation").getByRole("link", { name: "Feature map" })).toBeVisible();
});

test("a Feature domain opens in place, under its card, as its own Features", async ({ page }) => {
  const domain = await openFirstDomain(page);

  await expect(page).toHaveURL(/\/wiki\/features\?domain=[0-9A-Z]{26}$/);
  await expect(panelTitle(page)).toBeFocused();
  await expect(crumbs(page).locator("[aria-current='page']")).toHaveText(domain.name);
  // The card stays where it was, expanded, and the panel follows it in the document.
  const card = domainCards(page).first();
  await expect(card).toHaveAttribute("aria-expanded", "true");
  expect(await card.evaluate((node) => node.closest("li")?.nextElementSibling?.id)).toBe("panel");
  expect(await domainCards(page).count()).toBeGreaterThan(1);
  // Its own Features, with those of the Feature domains nested in it, are the
  // Features its card counted. A Feature from elsewhere is named apart, as no card.
  let nested = 0;
  for (const inner of await domainPanel(page).locator(NESTED_DOMAIN_CARD).all()) nested += await featuresIn(inner);
  expect((await domainPanel(page).locator(FEATURE_CARD).count()) + nested).toBe(domain.features);
});

test("the breadcrumb, the browser's Back and a copied URL each restore the level", async ({ page }) => {
  const feature = await openFeatureWithChart(page);
  const domainName = await crumbs(page).getByRole("link").last().innerText();

  // The breadcrumb leads up one level, to the Feature domain the Feature sits in.
  await crumbs(page).getByRole("link").last().click();
  await expect(panelTitle(page)).toHaveText(domainName);
  await expect(selectedFeature(page)).toHaveCount(0);
  const domainUrl = page.url();

  // Back returns to the Feature, and Back again to the Feature domain it was opened from.
  await page.goBack();
  await expect(featureTitle(page)).toHaveText(feature.name);
  await page.goBack();
  await expect(page).toHaveURL(urlEnding(feature.domainHref));
  await expect(panelTitle(page)).toBeVisible();

  // The address alone names the level: a copied URL opens the same one.
  await page.goto(domainUrl);
  await expect(panelTitle(page)).toHaveText(domainName);
  await page.goto(feature.href);
  await expect(featureTitle(page)).toHaveText(feature.name);

  // And the first crumb leads to the first level. The page was just loaded:
  // hydrating brings the selected Feature into view, which can move the crumb
  // from under a click sent before it, so the click is retried (clickUntil).
  await expect(async () => {
    await crumbs(page).getByRole("link").first().click();
    await expect(page).toHaveURL(/\/wiki\/features$/, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(domainPanel(page)).toHaveCount(0);
  await expect(domainCards(page).first()).toBeVisible();
});

test("two loads of one Feature domain lay out the same grid", async ({ page }) => {
  await openFirstDomain(page);
  // Measured from the panel, so where the map happens to be scrolled to does not count.
  const places = () =>
    domainPanel(page)
      .locator(FEATURE_CARD)
      .evaluateAll((cards) =>
        cards.map((card) => {
          const panel = card.closest("#panel")!.getBoundingClientRect();
          const { x, y, width, height } = card.getBoundingClientRect();
          return [card.getAttribute("data-feature-id"), x - panel.x, y - panel.y, width, height];
        }),
      );

  const first = await places();
  expect(first.length).toBeGreaterThan(0);
  await page.reload();
  await expect(panelTitle(page)).toBeVisible();
  expect(await places()).toEqual(first);
});

test("the list is reachable from the map and holds the same Features", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  let onTheMap = 0;
  for (const card of await domainCards(page).all()) onTheMap += await featuresIn(card);

  await featureMap(page).getByRole("navigation", { name: "Form of the Feature map" }).getByRole("link", { name: "List" }).click();
  await expect(page).toHaveURL(/\/wiki\/features\?view=list$/);
  const list = featureList(page);
  await expect(list).toBeVisible();
  // A nested Feature domain is closed until a reader opens it.
  const closed = list.locator("a[aria-expanded='false']");
  for (let guard = 0; guard < 50 && (await closed.count()) > 0; guard++) {
    const before = await closed.count();
    await closed.first().click();
    await expect(closed).not.toHaveCount(before);
  }
  await expect(list.locator(FEATURE_LINK)).toHaveCount(onTheMap);

  // Every Feature is a link, so the keyboard reaches each one.
  await list.locator(FEATURE_LINK).last().focus();
  await expect(list.locator(FEATURE_LINK).last()).toBeFocused();

  await featureMap(page).getByRole("navigation", { name: "Form of the Feature map" }).getByRole("link", { name: "Map" }).click();
  await expect(page).toHaveURL(/\/wiki\/features$/);
  await expect(domainCards(page).first()).toBeVisible();
});

test("a Feature names the Features it relates to, each with a reason, and each opens that Feature", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  const domains = await domainCards(page).evaluateAll((cards) => cards.map((card) => card.getAttribute("href")!));
  // The first Feature, in the map's order, that relates to another.
  const related = domainPanel(page).locator(`${FEATURE_CARD}[data-has-relation]`).first();
  for (const href of domains) {
    await page.goto(href);
    await expect(panelTitle(page)).toBeVisible();
    if ((await related.count()) > 0) break;
  }
  const href = (await related.getAttribute("href"))!;
  await related.click();
  await expect(page).toHaveURL(urlEnding(href));
  await expect(featureTitle(page)).toBeFocused();

  const others = selectedFeature(page)
    .getByRole("region", { name: "Related Features, and why" })
    .locator("li:has(> a[data-related-feature])");
  expect(await others.count()).toBeGreaterThan(0);
  for (const other of await others.all()) {
    await expect(other).toHaveAttribute("data-relation-kind", /^(state-chart|hand-over|page|source-file)$/);
    await expect(other.locator("p")).toContainText(/^(Both (link|cite) |“.+” hands over to “)/);
  }
  const first = others.first().locator("a[data-related-feature]");
  const [otherHref, otherName] = [(await first.getAttribute("href"))!, await first.innerText()];
  await first.click();

  await expect(page).toHaveURL(urlEnding(otherHref));
  await expect(featureTitle(page)).toHaveText(otherName);
  // A relation has two ends: the Feature it led to names the one it came from.
  await expect(selectedFeature(page).locator(`a[data-related-feature][href='${href}']`)).toBeVisible();
});

test("a selected Feature lights the cards of its related Features in its Feature domain, and fades the rest", async ({ page }) => {
  const feature = await openFeatureWithChart(page);
  const selected = domainPanel(page).locator(`${FEATURE_CARD}[aria-current='true']`);
  // Its card closes it: up one level, to the Feature domain it was opened from.
  await expect(selected).toHaveAttribute("href", feature.domainHref);
  expect(await selected.evaluate((card) => card.closest("li")?.nextElementSibling?.id)).toBe("detail");

  const lit = domainPanel(page).locator(`${FEATURE_CARD}[data-lit='related']`);
  for (const card of await lit.all()) {
    await expect(card).toHaveAttribute("data-relation-kind", /^(state-chart|hand-over|page|source-file)$/);
    // The relation is in the card's name too, for a reader who does not see the border.
    expect(await card.evaluate((node) => node.textContent)).toMatch(
      new RegExp(`Related to ${feature.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (Both (link|cite) |“.+” hands over to “)`),
    );
  }
  // A card that is not related steps back, its words muted, and never by
  // opacity: its words keep their contrast (the scans below check it).
  const faded = domainPanel(page).locator(`${FEATURE_CARD}:not([data-lit])`).first();
  if ((await faded.count()) > 0) {
    const colour = (card: Locator) => card.evaluate((node) => getComputedStyle(node).color);
    await expect.poll(() => colour(faded)).not.toBe(await colour(selected));
    expect(Number(await faded.evaluate((card) => getComputedStyle(card).opacity))).toBe(1);
  }
});

test("a Feature says where it hands over to, and the Feature it hands over to says where it is reached from", async ({
  page,
}) => {
  // The map the repository commits names the Feature that hands over; the screen names nothing else.
  const map = JSON.parse(await readFile(join(process.cwd(), ".codewiki", "feature-map.json"), "utf8")) as {
    features: { featureId: string; handsOverTo?: { featureId: string; projectId?: string }[] }[];
  };
  const from = map.features.find((feature) => feature.handsOverTo?.some((entry) => !entry.projectId));
  expect(from, "the committed Feature map holds a hand-over").toBeTruthy();

  await page.goto(await projectUrl(page, "/wiki/features?view=list"));
  const link = featureList(page).locator(`${FEATURE_LINK}[href*='${from!.featureId}']`).first();
  await link.click();
  await expect(featureTitle(page)).toBeFocused();
  const fromName = await featureTitle(page).innerText();

  const handOvers = selectedFeature(page).getByRole("region", { name: "Hand-overs" });
  const to = handOvers.locator("a[data-hand-over]").first();
  const toName = await to.innerText();
  await to.click();
  await expect(featureTitle(page)).toHaveText(toName);
  // Stored on one side only: the other side's "reached from" is derived.
  await expect(
    selectedFeature(page).getByRole("region", { name: "Hand-overs" }).locator("a[data-reached-from]", { hasText: fromName }),
  ).toBeVisible();
});

test("a Feature leads to its State chart and back to its level of the map", async ({ page }) => {
  const feature = await openFeatureWithChart(page);

  const chart = await openItsChart(page);
  // One chart, one URL: the Feature is carried as the way back and is no part of the path.
  await expect(page).toHaveURL(/\/chart\/[a-z0-9-]+\?feature=[0-9A-Z]{26}$/);
  await expect(chart.getByRole("table")).toBeVisible();
  // The drawing arrives from the same model as the table.
  await expect(chart.locator("figure svg").first()).toBeVisible();

  await chart.getByRole("link", { name: `Back to ${feature.name}` }).click();

  await expect(page).toHaveURL(urlEnding(feature.href));
  await expect(featureTitle(page)).toHaveText(feature.name);
  await expect(featureTitle(page)).toBeInViewport();
});

test("an evidence name on a Feature and on a transition opens the cited source", async ({ page }) => {
  const feature = await openFeatureWithChart(page);
  const source = page.getByRole("dialog");

  // A piece of the Feature's Map evidence opens the window a Citation opens.
  await selectedFeature(page).getByRole("button", { name: /^Open the source of / }).first().click();
  await expect(source).toBeVisible();
  await expect(source.getByText(/^lines \d+–\d+ of \d+/)).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await page.keyboard.press("Escape");
  await expect(source).toBeHidden();
  // The window took that Escape: the map is still on the Feature.
  await expect(page).toHaveURL(urlEnding(feature.href));
  await expect(selectedFeature(page)).toBeVisible();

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
  // The Page's own list of the Features it explains, and no part of the map.
  const related = page.locator("[data-related-features]");
  await expect(related).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });

  await related.getByRole("link", { name: `Back to ${feature.name}` }).click();

  await expect(page).toHaveURL(urlEnding(feature.href));
  await expect(featureTitle(page)).toHaveText(feature.name);

  // The browser's own back button returns to the Page, and forward to the Feature.
  await page.goBack();
  await expect(related).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await page.goForward();
  await expect(featureTitle(page)).toHaveText(feature.name);
});

test("a Page reached without a Feature still lists the Features it explains", async ({ page }) => {
  await openFeatureWithChart(page);
  const chart = await openItsChart(page);
  // The owner Page, opened as a search result or a bookmark would open it: no return context.
  const ownerHref = (await chart.getByRole("link", { name: /^Owner Page/ }).getAttribute("href"))!;
  await page.goto(ownerHref.replace(/\?.*$/, ""));

  const related = page.locator("[data-related-features]");
  await expect(related).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  await expect(related.getByRole("link", { name: /^Back to/ })).toHaveCount(0);
  const first = related.locator(FEATURE_LINK).first();
  const href = (await first.getAttribute("href"))!;
  const name = await first.innerText();
  await first.click();

  await expect(page).toHaveURL(urlEnding(href));
  await expect(featureTitle(page)).toHaveText(name);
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

test("search lands on a Feature's level, and narrows to one kind", async ({ page }) => {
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
  await expect(featureTitle(page)).toHaveText(feature.name);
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

test("the levels can be walked down with the keyboard alone, and back up with Escape", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  const firstDomain = domainCards(page).first();
  await firstDomain.focus();
  await page.keyboard.press("Enter");

  // Focus lands on the title of what opened, so the next Tab is inside it.
  await expect(page).toHaveURL(/\/wiki\/features\?domain=[0-9A-Z]{26}$/);
  await expect(panelTitle(page)).toBeFocused();
  const firstFeature = domainPanel(page).locator(FEATURE_CARD).first();
  for (let presses = 0; presses < 10 && !(await firstFeature.evaluate((el) => el === document.activeElement)); presses++) {
    await page.keyboard.press("Tab");
  }
  await expect(firstFeature).toBeFocused();
  const featureId = (await firstFeature.getAttribute("data-feature-id"))!;
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/wiki\/features\/[^/?]+--[0-9A-Z]{26}$/);
  await expect(featureTitle(page)).toBeFocused();

  // Escape goes up one level, and focus returns to the card the reader went down through.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/wiki\/features\?domain=[0-9A-Z]{26}$/);
  await expect(selectedFeature(page)).toHaveCount(0);
  await expect(domainPanel(page).locator(`${FEATURE_CARD}[data-feature-id='${featureId}']`)).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/wiki\/features$/);
  await expect(domainPanel(page)).toHaveCount(0);
  await expect(domainCards(page).first()).toBeFocused();
});

test("a Feature id the map does not hold says the Feature moved or was removed", async ({ page }) => {
  // A well-formed id that names nothing.
  const unknownId = `01M7${"Z".repeat(22)}`;
  await page.goto(await projectUrl(page, `/wiki/features/gone--${unknownId}`));

  await expect(featureMap(page).getByRole("status")).toContainText("moved or was removed");
  await expect(selectedFeature(page)).toHaveCount(0);
  // The map is still there to pick from.
  expect(await domainCards(page).count()).toBeGreaterThan(0);
});

test("no serious accessibility violations on any level of the map, the list or a State chart", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  const feature = await openFeatureWithChart(page);
  expect(await blockingViolations(page)).toEqual([]);

  const chart = await openItsChart(page);
  await expect(chart.locator("figure svg").first()).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  await page.goto(feature.domainHref);
  await expect(panelTitle(page)).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  await page.goto(await projectUrl(page, "/wiki/features?view=list"));
  await expect(featureList(page)).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
});

test("the levels of the map and the State chart pass the scan in the dark theme too", async ({ page }) => {
  // Scoped to the two views: the rest of the app is scanned in the light
  // theme only (axe.spec.ts), and what it does in the dark is not theirs.
  const map = "[role=region][aria-label='Feature map']";
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/dark/);
  expect(await blockingViolations(page, map)).toEqual([]);

  const feature = await openFeatureWithChart(page);
  expect(await blockingViolations(page, map)).toEqual([]);

  const chart = await openItsChart(page);
  await expect(chart.locator("figure svg").first()).toBeVisible();
  expect(await blockingViolations(page, "[role=region][aria-label='State chart']")).toEqual([]);

  await page.goto(feature.domainHref);
  await expect(panelTitle(page)).toBeVisible();
  expect(await blockingViolations(page, map)).toEqual([]);
});

test("every level of the map, the list and a State chart fit a phone screen", async ({ page }) => {
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(await projectUrl(page, "/wiki/features"));
    await expect(featureMap(page).getByRole("heading", { level: 1 })).toBeVisible();
    expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
  }

  // The grid reflows to one column, and the walk down the levels is the same.
  await openFeatureWithChart(page);
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
  await page.goBack();
  await expect(panelTitle(page)).toBeVisible();
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
  await page.goForward();
  await expect(featureTitle(page)).toBeVisible();

  await openItsChart(page);
  // The transition table is wider than the screen and scrolls inside its own box.
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);

  await page.goto(await projectUrl(page, "/wiki/features?view=list"));
  await expect(featureList(page)).toBeVisible();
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
