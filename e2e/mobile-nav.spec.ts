import { expect, test } from "@playwright/test";
import { clickUntil, FIRST_RENDER_TIMEOUT_MS, pageHrefs, urlEnding } from "./helpers";

/**
 * Journey 3 — use the wiki on a phone. This is the journey that did not exist:
 * below `md` the sidebar was `hidden` with nothing in its place, so the page
 * forest, the view switcher, and the freshness legend were all unreachable
 * (AUD-003). Every case here would have failed before that fix, and none of them
 * could have been caught by a unit test — the breakpoint is the bug.
 */

test.use({ viewport: { width: 375, height: 812 } });

const nav = "#wiki-navigation";

test("reaches the page forest through the drawer", async ({ page }) => {
  await page.goto("/");

  await expect(page.locator(nav)).toBeHidden();
  await clickUntil(page.getByRole("button", { name: /browse wiki/i }), page.locator(nav));

  await expect(page.locator(nav)).toBeVisible();
  await expect(page.locator(nav)).toHaveAttribute("aria-modal", "true");
  // Focus lands inside, so a keyboard user is not left behind the overlay.
  await expect(
    page.getByRole("button", { name: "Close wiki navigation" }),
  ).toBeFocused();
});

test("following a link closes the drawer it covered the page with", async ({ page }) => {
  await page.goto("/");
  await clickUntil(page.getByRole("button", { name: /browse wiki/i }), page.locator(nav));

  // A page link, not the view switcher: following a page is the case that
  // matters, since that is what the drawer is covering.
  const href = (await pageHrefs(page))[1]!;
  await page.locator(`${nav} a[href="${href}"]`).first().click();

  await expect(page).toHaveURL(urlEnding(href), { timeout: FIRST_RENDER_TIMEOUT_MS });
  await expect(page.locator(nav)).toBeHidden();
});

test("Escape closes the drawer", async ({ page }) => {
  await page.goto("/");
  await clickUntil(page.getByRole("button", { name: /browse wiki/i }), page.locator(nav));

  await page.keyboard.press("Escape");

  await expect(page.locator(nav)).toBeHidden();
});

test("nothing overflows sideways at 320px", async ({ page }) => {
  // The header carries brand, search, New page, the Agent control, theme, and
  // the project switcher. Before AUD-003 that row simply ran off the screen.
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /browse wiki/i })).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );

  expect(overflow).toBeLessThanOrEqual(0);
});

test("the desktop sidebar comes back above the breakpoint", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(nav)).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 800 });

  await expect(page.locator(nav)).toBeVisible();
  await expect(page.getByRole("button", { name: /browse wiki/i })).toBeHidden();
  await expect(page.getByRole("separator", { name: "Resize sidebar" })).toBeVisible();
});
