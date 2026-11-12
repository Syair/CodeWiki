import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Routes the sidebar's fixed view switcher points at, as opposed to pages.
 *
 * Must list *every* entry in that nav. A view left out of this list survives
 * the filter below and is handed to a journey as though it were a Page — the
 * spec still passes (these routes have an h1 and change the URL too) while
 * quietly stopping exercising the thing it is named after.
 */
const VIEW_ROUTES = [
  "/wiki/plan",
  "/wiki/graph",
  "/wiki/drift",
  "/wiki/coverage",
  "/wiki/consolidate",
  "/wiki/ask",
  "/wiki/workspace",
  "/wiki/models",
];

/**
 * Hrefs of the sidebar's links to actual wiki pages, in forest order.
 *
 * These specs run against whatever wiki the repository holds, so a journey may
 * not name a page — but it must not accidentally address the view switcher
 * either, whose links sit in the same container and behave differently.
 */
export async function pageHrefs(page: Page): Promise<string[]> {
  const hrefs = await page
    .locator("#wiki-navigation a[href^='/wiki/']")
    .evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
  return hrefs.filter(
    (href) => href !== "" && !VIEW_ROUTES.some((route) => href.startsWith(route)),
  );
}

/**
 * How long a Page's first visit may take to arrive on the dev server. The first
 * request for a Page compiles its MDX, validates its Mermaid and reads its
 * freshness off git, and on CI's runners that alone has run past the default
 * 15s expect timeout, which is sized for interactions rather than cold renders.
 */
export const FIRST_RENDER_TIMEOUT_MS = 45_000;

export const PALETTE = "[role=dialog][aria-label='Search the wiki']";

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
