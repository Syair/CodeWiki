import { expect, test } from "@playwright/test";
import { pageHrefs, urlEnding } from "./helpers";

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
  // Plan and Graph both server-rendered zero headings before AUD-010, and a
  // route that renders its title only after hydration looks fine in a browser
  // while being nameless to anything that reads the document.
  for (const route of ["/wiki/plan", "/wiki/graph", "/wiki/catchup", "/wiki/consolidate"]) {
    await page.goto(route);
    await expect(page.locator("h1").first()).toBeAttached();
  }
});

test("skip link jumps past the header and the whole page forest", async ({ page }) => {
  await page.goto("/wiki/graph");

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
