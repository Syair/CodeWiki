import { expect, test } from "@playwright/test";
import { openPalette, PALETTE } from "./helpers";

/**
 * Journey 2 — find a page without knowing where it lives. The command palette is
 * the only route into the wiki that does not go through the sidebar, which also
 * makes it the fallback when the forest is deep.
 *
 * The query is a single common letter on purpose: this suite runs against
 * whatever wiki the repository happens to hold, so it must not depend on any
 * particular page existing.
 */

test("opens from the keyboard and navigates to a hit", async ({ page }) => {
  await page.goto("/");
  const startUrl = page.url();

  const palette = await openPalette(page);
  await expect(palette.locator("input")).toBeFocused();

  await palette.locator("input").fill("e");
  await expect(palette.locator("li button").first()).toBeVisible();

  await page.keyboard.press("Enter");

  await expect(page.locator(PALETTE)).toBeHidden();
  await expect(page).not.toHaveURL(startUrl);
});

test("closes on Escape without navigating", async ({ page }) => {
  await page.goto("/");
  const startUrl = page.url();

  await openPalette(page);

  await page.keyboard.press("Escape");

  await expect(page.locator(PALETTE)).toBeHidden();
  expect(page.url()).toBe(startUrl);
});

test("the header search control opens the same palette", async ({ page }) => {
  // Below `sm` this button is icon-only (AUD-003), so its accessible name is the
  // only thing that names it — for a screen reader and for this test alike.
  await page.goto("/");

  await page.getByRole("button", { name: "Search wiki" }).click();

  await expect(page.locator(`${PALETTE} input`)).toBeFocused();
});
