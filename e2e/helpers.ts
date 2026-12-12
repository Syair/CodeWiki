import AxeBuilder from "@axe-core/playwright";
import { expect, type APIRequestContext, type Locator, type Page, type Route } from "@playwright/test";

/**
 * Routes the sidebar's fixed view switcher points at, as opposed to pages.
 *
 * Must list *every* entry in that nav. A view left out of this list survives
 * the filter below and is handed to a journey as though it were a Page — the
 * spec still passes (these routes have an h1 and change the URL too) while
 * quietly stopping exercising the thing it is named after.
 */
const VIEW_ROUTES = [
  "/wiki/features",
  "/wiki/plan",
  "/wiki/drift",
  "/wiki/coverage",
  "/wiki/consolidate",
  "/wiki/ask",
  "/wiki/models",
];

/**
 * A link into the reader, in either tree: `/wiki/...` for a project with no
 * Project id, `/p/<projectId>/wiki/...` for one that has one. The checked-in
 * wiki has one, and a spec must not depend on that.
 */
export const WIKI_LINK = "a[href^='/wiki/'], a[href^='/p/']";

/** The project-relative `/wiki/...` path of a reader href, whichever tree it is in. */
export function wikiPath(href: string): string {
  return href.replace(/^\/p\/[^/]+(?=\/wiki(\/|$))/, "");
}

/**
 * Hrefs of the sidebar's links to actual wiki pages, in forest order.
 *
 * These specs run against whatever wiki the repository holds, so a journey may
 * not name a page — but it must not accidentally address the view switcher
 * either, whose links sit in the same container and behave differently.
 */
export async function pageHrefs(page: Page): Promise<string[]> {
  const hrefs = await page
    .locator("#wiki-navigation")
    .locator(WIKI_LINK)
    .evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
  return hrefs.filter(
    (href) =>
      wikiPath(href).startsWith("/wiki/") &&
      !VIEW_ROUTES.some((route) => wikiPath(href).startsWith(route)),
  );
}

async function currentProject(request: APIRequestContext) {
  const response = await request.get("/api/projects");
  if (!response.ok()) throw new Error(`Could not read the e2e registry: HTTP ${response.status()}`);
  const registry = (await response.json()) as {
    projects: { path: string; projectId: string | null; effectiveWikiDir: string }[];
    currentPath: string | null;
  };
  return registry.projects.find((project) => project.path === registry.currentPath);
}

/** The wiki dir the app reads for the currently selected project. */
export async function wikiDirUnderTest(request: APIRequestContext): Promise<string> {
  const project = await currentProject(request);
  if (!project) throw new Error("The e2e registry has no current project");
  return project.effectiveWikiDir;
}

let projectPrefix: string | undefined;

/**
 * The URL of a project-relative `/wiki/...` route in the project under test:
 * its canonical URL when the wiki has a Project id. A spec opens a route by
 * this URL so that it lands on the route itself. The legacy URL would answer
 * with a redirect, which a route that streams (`loading.tsx`) performs in the
 * browser, under whatever the spec does next.
 */
export async function projectUrl(page: Page, wikiUrl: string): Promise<string> {
  if (projectPrefix === undefined) {
    const current = await currentProject(page.request);
    projectPrefix = current?.projectId ? `/p/${current.projectId}` : "";
  }
  return `${projectPrefix}${wikiUrl}`;
}

/**
 * A multi-project diagram scans members' checkouts on every request. The
 * Overview streams its diagram after the member list, while the Map waits
 * for the scan to judge which calls it can fold. Either can exceed the
 * default 15s on a hosted runner (COD-319). Every navigation to such a
 * screen, `goto` and `reload` included, takes it as its own timeout: a
 * journey marked slow has a larger budget for its several screens, which a
 * navigation would otherwise inherit, so one that hangs would run on unseen.
 */
export const MEMBER_READ_TIMEOUT = 45_000;

/**
 * Wait until no button is part-way through fading in, and no CSS transition
 * or animation is running. A scan taken mid-way reads a contrast no reader
 * sees once it settles (COD-314). Controls now change opacity and colour at
 * once, but a control that still eases any property is waited for, so the
 * scan always sees a settled frame. Disabled buttons are exempt from the
 * contrast rule, so they need not settle.
 */
export async function buttonsSettled(page: Page): Promise<void> {
  // A button is enabled once what it depends on has loaded (the Agent list for
  // a generate button): until the page is quiet, a disabled one may be about to fade in.
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].every(
      (button) => button.disabled || getComputedStyle(button).opacity === "1",
    ) &&
    // And no CSS transition or animation is part-way (COD-314): a frame between
    // two colours or opacities is no state a reader settles on. An endless one
    // (a spinner) or a paused one never finishes, and is not waited for.
    document.getAnimations().every(
      (animation) => animation.playState !== "running" || animation.effect?.getComputedTiming().iterations === Infinity,
    ),
  );
}

/**
 * The blocking accessibility violations on the current page, each rendered
 * down to something you can act on without opening a trace: the rule, the
 * element, and axe's own account of why it failed.
 *
 * Scoped to `serious` and `critical`. A scan that reports everything gets
 * switched off the first time someone needs to ship; one that reports what
 * would actually stop a user stays on.
 */
export async function blockingViolations(page: Page, scope?: string): Promise<string[]> {
  const builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  // `scope` is a selector: scan that part of the page and nothing around it.
  const results = await (scope ? builder.include(scope) : builder).analyze();

  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .flatMap((v) =>
      v.nodes.map(
        (node) =>
          `${v.id} at ${node.target.join(" ")}: ${
            node.failureSummary?.replace(/\s+/g, " ").trim() ?? v.help
          }`,
      ),
    );
}

/** How far the document runs past the viewport sideways; 0 or less when nothing does. */
export function sidewaysOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

/**
 * How long a Page's first visit may take to arrive on the dev server. The first
 * request for a Page compiles its MDX, validates its Mermaid and reads its
 * freshness off git, and on CI's runners that alone has run past the default
 * 15s expect timeout, which is sized for interactions rather than cold renders.
 */
export const FIRST_RENDER_TIMEOUT_MS = 45_000;

export const PALETTE = "[role=dialog][aria-label='Search the wiki']";

/** Check the server-rendered buttons while scripts are still in flight.
 * Callers then click each action once, without retrying a lost click. */
export async function openWithScriptsHeld(page: Page, url: string, ...buttons: Locator[]): Promise<void> {
  const scripts = /\/_next\/static\/.*\.js(?:\?|$)/;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const hold = async (route: Route) => {
    await gate;
    await route.continue();
  };
  await page.route(scripts, hold);
  try {
    await page.goto(url, { waitUntil: "commit" });
    for (const button of buttons) {
      await expect(button).toBeVisible();
      expect(await button.isDisabled(), "A click before the handler attaches would be lost").toBe(true);
    }
  } finally {
    release();
  }
  await page.waitForLoadState("load");
  await page.unroute(scripts, hold);
  for (const button of buttons) await expect(button).toBeEnabled();
}

/**
 * Click `control` until `opened` shows, retrying a press the app swallowed.
 *
 * Same race as {@link openPalette}, reached through a pointer instead of the
 * keyboard: `click()` waits for the control to be actionable, not for React to
 * have attached its handler, so a click on a server-rendered but not-yet-
 * hydrated control lands on nothing and no later click is ever sent. Retrying
 * asserts the affordance works without asserting how fast hydration is.
 */
export async function clickUntil(control: Locator, opened: Locator): Promise<void> {
  await expect(async () => {
    await control.click();
    await expect(opened).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/**
 * Open the command palette with its keyboard shortcut, retrying until it opens.
 *
 * The shortcut is a `keydown` listener installed by an effect, so pressing it
 * the instant a route paints is a race the test loses about one run in five: the
 * server-rendered header is already there, nothing is listening yet, and the
 * press is swallowed. Retrying is the honest wait — it asserts the app becomes
 * interactive rather than guessing how long that takes.
 */
export async function openPalette(page: Page): Promise<Locator> {
  await expect(async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.locator(PALETTE)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return page.locator(PALETTE);
}

/** Anchor a URL fragment for `toHaveURL`. */
export function urlEnding(href: string): RegExp {
  return new RegExp(`${href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

/**
 * Open the first Page, in forest order, that `qualifies`, and return its href.
 *
 * For a journey that needs a Page with some shape (a cross-link in its prose,
 * an "On this page" rail) without naming one: the checked-in wiki is
 * regenerated, so any title a spec hard-codes can be renamed or removed out
 * from under it. `qualifies` runs once the Page's article has arrived.
 * `limit` bounds how many cold renders the search may cost.
 */
export async function openFirstPageWhere(
  page: Page,
  qualifies: (article: Locator) => Promise<boolean>,
  limit = 12,
): Promise<string> {
  await page.goto("/");
  await expect(page.locator("#wiki-navigation")).toBeVisible();
  const hrefs = (await pageHrefs(page)).slice(0, limit);
  for (const href of hrefs) {
    await page.goto(href);
    const article = page.locator("article");
    await expect(article).toBeAttached({ timeout: FIRST_RENDER_TIMEOUT_MS });
    if (await qualifies(article)) return href;
  }
  throw new Error(`none of the first ${hrefs.length} Pages in the forest qualifies`);
}

/** The Feature map view, at whichever level the URL names. */
export const featureMap = (page: Page) => page.getByRole("region", { name: "Feature map" });

/** The Feature domains of the first level's diagram, in the map's order. */
const DOMAIN_BOXES = "ol[aria-label='Feature domains']";

/** A Feature domain's box on the first level; an open Feature domain draws none. */
export const DOMAIN_CARD = `${DOMAIN_BOXES} > li > a[data-domain-key]`;

/** The boxes of the Feature domains, in the map's order. */
export const domainCards = (page: Page) => featureMap(page).locator(DOMAIN_CARD);

/** The open Feature domain, as the flow of its Features; absent on the first level. */
export const domainPanel = (page: Page) => featureMap(page).locator("#panel");

/** The open Feature domain's title, which takes the focus when it opens. */
export const panelTitle = (page: Page) => featureMap(page).locator("#panel-title");

/** The selected Feature, read in the panel beside its Feature domain's flow. */
export const selectedFeature = (page: Page) => featureMap(page).locator("[data-selected-feature]");

/** The selected Feature's title, which takes the focus when it opens. */
export const featureTitle = (page: Page) => featureMap(page).locator("#detail-title");

/** The Feature map as one list: its other form. */
export const featureList = (page: Page) => featureMap(page).locator("[data-feature-list]");

/** A Feature on the map or in the list: a link to `/wiki/features/<slug>--<id>`. A Feature domain's link has no such segment. */
export const FEATURE_LINK = "a[href*='/wiki/features/']";

/** A Feature of the open Feature domain: its box in the flow, or its name below it when no hand-over joins it. */
export const FEATURE_CARD = "a[data-feature-id]";

/** Another Feature domain in the open one's panel: a box at the edge of the flow that opens it. */
export const NESTED_DOMAIN_CARD = "a[data-domain-key]";

/**
 * Walk down the map to the first Feature that links a State chart and open
 * it. Returns the Feature's URL and its name as the screen shows them, and
 * the URL of the Feature domain it was opened from.
 *
 * Found by what a card is, never by its words: the map under test is the one
 * the repository commits, and a Feature's own name may say "State chart".
 */
export async function openFeatureWithChart(
  page: Page,
): Promise<{ href: string; name: string; domainHref: string }> {
  await page.goto(await projectUrl(page, "/wiki/features"));
  await expect(domainCards(page).first()).toBeVisible();
  const feature = domainPanel(page).locator(`${FEATURE_CARD}[data-links-state-chart]`).first();
  let domains = featureMap(page).locator(`${DOMAIN_CARD}[data-has-state-chart]`);
  let domainHref = "";
  // A Feature domain may hold its State charts in a Feature domain nested in it.
  for (let depth = 0; depth < 6 && (await feature.count()) === 0; depth++) {
    const domain = domains.first();
    domainHref = (await domain.getAttribute("href"))!;
    await domain.click();
    await expect(page).toHaveURL(urlEnding(domainHref));
    await expect(panelTitle(page)).toBeVisible();
    domains = domainPanel(page).locator(`${NESTED_DOMAIN_CARD}[data-has-state-chart]`);
  }
  const href = (await feature.getAttribute("href"))!;
  await feature.click();
  await expect(page).toHaveURL(urlEnding(href));
  await expect(featureTitle(page)).toBeVisible();
  return { href, name: await featureTitle(page).innerText(), domainHref };
}
