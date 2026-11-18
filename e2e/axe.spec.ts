import { expect, test } from "@playwright/test";
import { blockingViolations, FIRST_RENDER_TIMEOUT_MS, pageHrefs, projectUrl } from "./helpers";

/**
 * Automated accessibility scan of the routes a reader actually lands on.
 *
 * axe catches the machine-checkable class of problem — an unlabelled control, a
 * heading level jumped, contrast below threshold, an `aria-hidden` element left
 * in the tab order. That is a floor, not a ceiling: it cannot tell you the
 * sidebar is unreachable on a phone or that a click-to-edit field ignores the
 * keyboard, which is why the journey specs exist alongside it.
 *
 * `blockingViolations` (helpers) is the scan: `serious` and `critical` only.
 */

const ROUTES = [
  "/wiki/features",
  "/wiki/plan",
  "/wiki/consolidate",
  "/wiki/drift",
  "/wiki/coverage",
  "/wiki/coverage/map",
  "/wiki/ask",
  "/wiki/workspace",
  "/wiki/models",
];

for (const route of ROUTES) {
  test(`no serious accessibility violations on ${route}`, async ({ page }) => {
    await page.goto(await projectUrl(page, route));
    await expect(page.locator("#main-content")).toBeAttached();

    expect(await blockingViolations(page)).toEqual([]);
  });
}

test("no serious accessibility violations on a wiki page", async ({ page }) => {
  // Reader content is agent-authored MDX, so this is also a check on the
  // component library those pages are built from. `/` opens the Feature
  // map, so the Page is taken from the forest.
  await page.goto("/");
  await expect(page.locator("#wiki-navigation")).toBeVisible();
  await page.goto((await pageHrefs(page))[0]!);
  await expect(page.locator("article")).toBeAttached({ timeout: FIRST_RENDER_TIMEOUT_MS });

  expect(await blockingViolations(page)).toEqual([]);
});
