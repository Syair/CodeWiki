import { expect, test } from "@playwright/test";
import { openFirstPageWhere, pageHrefs, urlEnding, projectUrl, WIKI_LINK } from "./helpers";

/**
 * Journey 1 — read the wiki. The thing the product is for: arrive, find a page
 * in the forest, open it, and land on its content.
 */

test("opens a page from the sidebar forest", async ({ page }) => {
  await page.goto("/");

  // `/` redirects into the reader, so this also covers the bootstrap path.
  await expect(page).toHaveURL(/\/wiki\//);
  await expect(page.locator("#wiki-navigation")).toBeVisible();

  const hrefs = await pageHrefs(page);
  expect(hrefs.length).toBeGreaterThan(1);
  const href = hrefs[1]!;
  await page.locator(`#wiki-navigation a[href="${href}"]`).first().click();

  await expect(page).toHaveURL(urlEnding(href));
  // One h1 that names the page — the check AUD-010 was about.
  await expect(page.locator("main h1").first()).toBeVisible();
});

test("every wiki route names itself with an h1", async ({ page }) => {
  // Plan server-rendered zero headings before AUD-010, and a route that
  // renders its title only after hydration looks fine in a browser while
  // being nameless to anything that reads the document.
  for (const route of ["/wiki/plan", "/wiki/consolidate"]) {
    await page.goto(await projectUrl(page, route));
    await expect(page.locator("h1").first()).toBeAttached();
  }
});

test("navigation in the reader is links, not buttons that navigate", async ({ page }) => {
  // CrossLink, the related rail, and the "On this page" entries were all buttons
  // calling `router.push` or scrolling (AUD-011): identical to look at, and
  // incapable of Cmd-click, middle-click, "Copy link address", or being listed
  // as links by a screen reader. This asserts the shape a reader relies on.
  //
  // The article streams in behind the route's loading skeleton, and `main`
  // wraps the sidebar as well — so anything scoped to `main` alone is
  // satisfied by nav links before the page itself has arrived. The helper
  // waits for the article; the assertions below run against it. Which Page
  // is not named: the first in the forest whose prose cross-links another
  // and that has an "On this page" rail.
  await openFirstPageWhere(
    page,
    async (candidate) =>
      (await candidate.locator(WIKI_LINK).count()) > 0 &&
      (await page.locator("aside a[href^='#']").count()) > 0,
  );
  const article = page.locator("article");

  // A cross-link inside prose points at a real page URL.
  const crossLink = article.locator(WIKI_LINK).first();
  await expect(crossLink).toHaveAttribute("href", /\/wiki\/.+/);

  // Every "On this page" entry is a fragment link, and its target exists —
  // server-rendered, so the two are derived consistently rather than matched by
  // heading text at runtime.
  const toc = page.locator("aside a[href^='#']");
  await expect(toc.first()).toBeAttached();
  const count = await toc.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const href = await toc.nth(i).getAttribute("href");
    await expect(page.locator(`main ${href}`)).toBeAttached();
  }
});

test("skip link jumps past the header and the whole page forest", async ({ page }) => {
  await page.goto(await projectUrl(page, "/wiki/plan"));

  const skip = page.getByRole("link", { name: "Skip to main content" });
  // Clipped to a pixel until focused: it is not chrome, it is an escape hatch.
  const hidden = await skip.boundingBox();
  expect(hidden!.width).toBeLessThan(4);

  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  const shown = await skip.boundingBox();
  expect(shown!.width).toBeGreaterThan(40);

  await page.keyboard.press("Enter");

  await expect(page.locator("#main-content")).toBeFocused();
});
