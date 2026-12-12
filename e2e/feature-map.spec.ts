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
  openFeatureWithChart,
  openPalette,
  panelTitle,
  projectUrl,
  selectedFeature,
  sidewaysOverflow,
  urlEnding,
  wikiDirUnderTest,
} from "./helpers";

/**
 * Journey 5 — read the app Feature by Feature. The Feature map is the default
 * entry, a flow of hand-overs that opens one level at a time: the app as its
 * Feature domains with the hand-overs between them as arrows, one Feature
 * domain as the flow of its Features, and one Feature selected in it, read in
 * the panel beside the flow. From a Feature a reader reaches the State chart
 * and the Pages behind it, and comes back to the same level.
 *
 * The map under test is the one the repository commits, so nothing here names
 * a Feature domain, a Feature, a chart or a Page. A journey takes the first
 * card of the kind it needs, and reads every name it needs off the screen.
 */

const stateChart = (page: Page) => page.getByRole("region", { name: "State chart" });
const crumbs = (page: Page) => featureMap(page).getByRole("navigation", { name: "Levels of the Feature map" });
/** The flow diagram of the level on screen. */
const diagram = (page: Page) => featureMap(page).locator("[data-flow-diagram]");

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

test("the app opens on the first level of the Feature map: its Feature domains, and the hand-overs between them as arrows", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveURL(/\/wiki\/features$/);
  const map = featureMap(page);
  await expect(map.getByRole("heading", { level: 1 })).toHaveText("Feature map");
  expect(await domainCards(page).count()).toBeGreaterThan(0);
  // Every Feature is a box one level down: the first level's diagram links none.
  await expect(diagram(page).locator(FEATURE_LINK)).toHaveCount(0);
  await expect(domainPanel(page)).toHaveCount(0);
  // The committed map hands over across its Feature domains, and each arrow is read as sentences.
  const labels = diagram(page).locator("button[data-arrow-label]");
  expect(await labels.count()).toBeGreaterThan(0);
  for (const label of await labels.all()) await expect(label).toHaveAttribute("aria-label", / goes on to /);
  // The sidebar lists it, and marks it as where the reader is.
  await expect(page.locator("#wiki-navigation").getByRole("link", { name: "Feature map" })).toBeVisible();
});

test("an arrow between two Feature domains lists every hand-over it carries, each leading to its Feature", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  const label = diagram(page).locator("button[data-arrow-label]").first();
  await label.click();
  await expect(label).toHaveAttribute("aria-expanded", "true");

  const listed = featureMap(page).locator("[data-arrow-hand-overs] > li");
  expect(await listed.count()).toBeGreaterThan(0);
  for (const sentence of await listed.all()) await expect(sentence).toHaveText(/^Done with .+, the user goes on to .+\.$/);
  // The arrow it opened stays lit, and the others step back.
  const id = (await label.getAttribute("data-arrow-label"))!;
  await expect(diagram(page).locator(`g[data-flow-arrow='${id}']`)).toHaveAttribute("data-emphasis", "lit");

  const target = listed.first().locator(FEATURE_LINK).last();
  const [href, name] = [(await target.getAttribute("href"))!, await target.innerText()];
  await target.click();
  await expect(page).toHaveURL(urlEnding(href));
  await expect(featureTitle(page)).toHaveText(name);
});

test("a Feature domain opens as the flow of its own Features", async ({ page }) => {
  const domain = await openFirstDomain(page);

  await expect(page).toHaveURL(/\/wiki\/features\?domain=[0-9A-Z]{26}$/);
  await expect(panelTitle(page)).toBeFocused();
  await expect(crumbs(page).locator("[aria-current='page']")).toHaveText(domain.name);
  // The first level's boxes give way to its Features; another Feature domain is a dashed box at the edge.
  await expect(domainCards(page)).toHaveCount(0);
  // Its Features at any depth are the Features its box counted: a box each where a
  // hand-over joins it, a name below where none does.
  expect(await domainPanel(page).locator(FEATURE_CARD).count()).toBe(domain.features);
  for (const edge of await domainPanel(page).locator("a[data-edge-domain]").all()) {
    await expect(edge).toHaveAttribute("href", /\/wiki\/features\?domain=/);
  }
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

test("the rightmost and lowest Features stay in view on resize, and Escape restores the diagram", async ({ page }) => {
  const large = { width: 1920, height: 1080 };
  await page.setViewportSize(large);
  await page.goto(await projectUrl(page, "/wiki/features?view=overview"));
  const canvas = diagram(page);
  const cards = canvas.locator(FEATURE_CARD);
  await expect(cards.first()).toBeVisible();
  const position = () =>
    canvas.evaluate((el) => [el.scrollLeft, el.scrollTop, el.closest("[data-relation-root]")!.scrollTop]);
  const arrows = canvas.locator("[data-flow-arrow]");
  const cardCount = await cards.count();
  const arrowCount = await arrows.count();
  for (const edge of ["right", "bottom"] as const) {
    const index = await cards.evaluateAll((links, side) => {
      const edges = links.map((link) => link.getBoundingClientRect()[side]);
      return edges.indexOf(Math.max(...edges));
    }, edge);
    const card = cards.nth(index);
    await card.scrollIntoViewIfNeeded();
    const before = await position();
    await card.click();
    await expect(featureTitle(page)).toBeFocused();
    await expect(featureTitle(page)).toBeInViewport({ ratio: 0.99 });
    await expect(card).toBeInViewport({ ratio: 0.99 });
    await expect(cards).toHaveCount(cardCount);
    await expect(arrows).toHaveCount(arrowCount);
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(card).toBeInViewport({ ratio: 0.99 });
    await expect(featureTitle(page)).toBeInViewport({ ratio: 0.99 });
    await page.setViewportSize(large);
    await featureMap(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.keyboard.press("Escape");
    await expect(card).toBeFocused();
    await expect.poll(position).toEqual(before);
  }
});

test("two loads of one Feature domain lay out the same diagram", async ({ page }) => {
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

test("the overview draws every hand-over at once and lights the whole path through a Feature", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  await featureMap(page).getByRole("navigation", { name: "Form of the Feature map" }).getByRole("link", { name: "Overview" }).click();
  await expect(page).toHaveURL(/\/wiki\/features\?view=overview$/);
  const overview = featureMap(page).locator("[data-overview]");
  await expect(overview.locator("[data-frame]").first()).toBeVisible();

  // Every hand-over is one arrow, from one Feature to another.
  const arrows = overview.locator("g[data-flow-arrow]");
  const edges = await arrows.evaluateAll((all) =>
    all.map((arrow) => [arrow.getAttribute("data-hand-over-from")!, arrow.getAttribute("data-hand-over-to")!]),
  );
  expect(edges.length).toBeGreaterThan(0);
  await expect(overview.getByRole("list", { name: "Hand-overs of the map" }).getByRole("listitem")).toHaveCount(edges.length);

  const box = overview.locator(`[data-flow-diagram] ${FEATURE_CARD}`).first();
  const node = `feature:${await box.getAttribute("data-feature-id")}`;
  await box.click();
  await expect(featureTitle(page)).toBeFocused();
  await expect(page).toHaveURL(/[?&]view=overview(&|$)/);
  await expect(overview.locator(`${FEATURE_CARD}[aria-current='true']`)).toHaveAttribute("data-emphasis", "selected");

  // What the Feature leads to and what leads to it, at any distance.
  const reach = (step: (edge: string[]) => [string, string]) => {
    const seen = new Set([node]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const edge of edges) {
        const [here, next] = step(edge);
        if (seen.has(here) && !seen.has(next)) [grew] = [true, seen.add(next)];
      }
    }
    return seen;
  };
  const after = reach(([from, to]) => [from!, to!]);
  const before = reach(([from, to]) => [to!, from!]);
  for (const [index, arrow] of (await arrows.all()).entries()) {
    const [from, to] = edges[index]!;
    const onPath = (after.has(from!) && after.has(to!)) || (before.has(from!) && before.has(to!));
    await expect(arrow).toHaveAttribute("data-emphasis", onPath ? "lit" : "faded");
  }

  // The Features with no hand-over are one box per Feature domain, which lists them.
  const alone = overview.locator("button[data-alone-box]").first();
  const count = Number((await alone.innerText()).match(/\+(\d+)/)![1]);
  await alone.click();
  await expect(alone).toHaveAttribute("aria-expanded", "true");
  await expect(overview.locator("[data-alone-list] a")).toHaveCount(count);
  await overview.locator("[data-alone-list] a").first().click();
  await expect(featureTitle(page)).toBeVisible();
  await expect(page).toHaveURL(/[?&]view=overview(&|$)/);

  // A direct link starts with the list collapsed. Its group represents
  // the selected Feature on the diagram and takes focus on returning.
  await page.reload();
  await expect(featureTitle(page)).toBeFocused();
  await expect(alone).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Escape");
  await expect(alone).toBeFocused();
});

test("a Feature names the Features it shares a State chart, a Page or a source file with, each with a reason", async ({
  page,
}) => {
  // The first Feature, in the map's order, that cites a source file another Feature cites too.
  const map = JSON.parse(await readFile(join(await wikiDirUnderTest(page.request), "feature-map.json"), "utf8")) as {
    features: { featureId: string; evidence: { reference: { path: string } }[] }[];
  };
  const citing = new Map<string, Set<string>>();
  for (const feature of map.features) {
    for (const { reference } of feature.evidence) {
      citing.set(reference.path, (citing.get(reference.path) ?? new Set()).add(feature.featureId));
    }
  }
  const shared = map.features.find((feature) =>
    feature.evidence.some(({ reference }) => citing.get(reference.path)!.size > 1),
  );
  expect(shared, "two Features of the committed map cite one source file").toBeTruthy();

  await page.goto(await projectUrl(page, "/wiki/features?view=list"));
  const link = featureList(page).locator(`${FEATURE_LINK}[href*='${shared!.featureId}']`).first();
  const href = (await link.getAttribute("href"))!;
  await link.click();
  await expect(featureTitle(page)).toBeFocused();

  const others = selectedFeature(page)
    .getByRole("region", { name: "Shares a State chart, a Page or a source file with" })
    .locator("li:has(> a[data-related-feature])");
  expect(await others.count()).toBeGreaterThan(0);
  for (const other of await others.all()) {
    // A hand-over is an arrow and a line under Hand-overs, never one of these.
    await expect(other).toHaveAttribute("data-relation-kind", /^(state-chart|page|source-file)$/);
    await expect(other.locator("p")).toContainText(/^Both (link|cite) /);
  }
  const first = others.first().locator("a[data-related-feature]");
  const [otherHref, otherName] = [(await first.getAttribute("href"))!, await first.innerText()];
  await first.click();

  await expect(page).toHaveURL(urlEnding(otherHref));
  await expect(featureTitle(page)).toHaveText(otherName);
  // A relation has two ends: the Feature it led to names the one it came from.
  await expect(selectedFeature(page).locator(`a[data-related-feature][href='${href}']`)).toBeVisible();
});

test("a selected Feature keeps its hand-overs both ways lit, and fades the rest", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/features"));
  const domains = await domainCards(page).evaluateAll((cards) => cards.map((card) => card.getAttribute("href")!));
  // The first Feature domain whose flow draws a box.
  const box = domainPanel(page).locator(`[data-flow-diagram] ${FEATURE_CARD}`).first();
  for (const href of domains) {
    await page.goto(href);
    await expect(panelTitle(page)).toBeVisible();
    if ((await box.count()) > 0) break;
  }
  const featureId = (await box.getAttribute("data-feature-id"))!;
  await box.click();
  await expect(featureTitle(page)).toBeFocused();

  const selected = domainPanel(page).locator(`${FEATURE_CARD}[aria-current='true']`);
  await expect(selected).toHaveAttribute("data-feature-id", featureId);
  await expect(selected).toHaveAttribute("data-emphasis", "selected");
  const node = `feature:${featureId}`;
  const arrows = domainPanel(page).locator("g[data-flow-arrow]");
  let lit = 0;
  for (const arrow of await arrows.all()) {
    const ends = [await arrow.getAttribute("data-hand-over-from"), await arrow.getAttribute("data-hand-over-to")];
    const touches = ends.includes(node);
    if (touches) lit += 1;
    await expect(arrow).toHaveAttribute("data-emphasis", touches ? "lit" : "faded");
  }
  // A box is drawn only for a Feature a hand-over joins, so the selected one has an arrow lit.
  expect(lit).toBeGreaterThan(0);
  // What the arrows show is said too, one sentence a hand-over.
  const sentences = domainPanel(page).getByRole("list", { name: /^Hand-overs of / }).getByRole("listitem");
  expect(await sentences.count()).toBeGreaterThanOrEqual(lit);
  for (const sentence of await sentences.all()) await expect(sentence).toHaveText(/ goes on to /);
});

test("a Feature says where it hands over to, and the Feature it hands over to says where it is reached from", async ({
  page,
}) => {
  // The map the repository commits names the Feature that hands over; the screen names nothing else.
  const map = JSON.parse(await readFile(join(await wikiDirUnderTest(page.request), "feature-map.json"), "utf8")) as {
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
  const opener = selectedFeature(page).getByRole("button", { name: /^Open the source of / }).first();
  let release!: () => void;
  const loading = new Promise<void>((done) => { release = done; });
  await page.route("**/api/source?*", async (route) => {
    await loading;
    await route.continue();
  });
  const frame = async () => [
    await source.boundingBox(),
    await source.getByRole("button", { name: "Close", exact: true }).boundingBox(),
  ];
  await opener.click();
  let before: Awaited<ReturnType<typeof frame>>;
  try {
    await expect(source.getByRole("status")).toBeVisible();
    before = await frame();
  } finally {
    release();
  }
  await expect(source.getByText(/^lines \d+–\d+ of \d+/)).toBeVisible({ timeout: FIRST_RENDER_TIMEOUT_MS });
  expect(await frame()).toEqual(before);
  await expect(source.getByRole("link", { name: "Open in editor" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(source).toBeHidden();
  await expect(opener).toBeFocused();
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
  // Six unscoped axe scans, the overview's among them: ~45s on a quiet machine,
  // past the 60s budget on a loaded CI runner.
  test.slow();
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

  await page.goto(await projectUrl(page, "/wiki/features?view=overview"));
  await expect(featureMap(page).locator("[data-overview] [data-frame]").first()).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
});

test("the levels of the map and the State chart pass the scan in the dark theme too", async ({ page }) => {
  // Scan the full screen, including the common header, on every level.
  test.slow();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByRole("button", { name: "Create a new page" })).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  const feature = await openFeatureWithChart(page);
  expect(await blockingViolations(page)).toEqual([]);

  const chart = await openItsChart(page);
  await expect(chart.locator("figure svg").first()).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  await page.goto(feature.domainHref);
  await expect(panelTitle(page)).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
});

test("a narrow screen opens the list form, and every level of it fits a phone screen", async ({ page }) => {
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(await projectUrl(page, "/wiki/features"));
    await expect(featureMap(page).getByRole("heading", { level: 1 })).toBeVisible();
    // The diagram is drawn for a wide screen only; here the same Features are a list.
    await expect(featureList(page)).toBeVisible();
    await expect(diagram(page)).toBeHidden();
    expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
  }

  const feature = featureList(page).locator(`${FEATURE_LINK}[data-links-state-chart]`).first();
  const href = (await feature.getAttribute("href"))!;
  await feature.click();
  await expect(page).toHaveURL(urlEnding(href));
  await expect(featureTitle(page)).toBeVisible();
  expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
  await page.goBack();
  await expect(featureList(page)).toBeVisible();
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
  const transition = "Hands over to “Checkout (Store)” in another project (transition Reference src/checkout.ts#L21-21)";
  await proposalWaiting(page, [{ ...ADDED, links: [...ADDED.links, transition] }, CHANGED, REMOVED], [ADDED_DOMAIN]);
  const review = page.locator("[data-map-generation='review']");
  const scope = "[data-map-generation='review']";

  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(review.getByRole("heading", { name: "Review the proposal" })).toBeVisible({
    timeout: FIRST_RENDER_TIMEOUT_MS,
  });
  await expect(review.getByText(transition, { exact: true })).toBeVisible();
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
