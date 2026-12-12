import { expect, test } from "@playwright/test";
import { clickUntil, openPalette, PALETTE } from "./helpers";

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

/**
 * A prose hit as `/api/search-body` returns it. Stubbed rather than drawn from
 * the wiki: these specs run against whatever pages the repository happens to
 * hold, so asserting that some real page contains some phrase would be exactly
 * the content dependency this suite avoids. What is worth pinning here is the
 * wiring: the palette asks, lists the answer as its Page in the one ranked
 * list, and opens the passage rather than the top of the page.
 */
const PROSE_HIT = {
  id: "01ABCDEF0123456789ABCDEFGH",
  slug: "prose-fixture",
  pageTitle: "Prose fixture",
  heading: "A section",
  // It holds the query, as a strict body match's passage always does.
  passage: "…a passage that only body search can reach: zzqqx…",
};

test("lists a prose match as its Page, and opens the passage", async ({
  page,
}) => {
  await page.route("**/api/search-body?*", (route) =>
    route.fulfill({ json: { hits: [PROSE_HIT] } }),
  );
  await page.goto("/");

  const palette = await openPalette(page);
  // A query no title, heading, or citation can match, so the only rows left
  // are the ones that came from the prose endpoint.
  await palette.locator("input").fill("zzqqx");

  // One Page result, whose best hit is in its text, under the heading it opens at.
  const hit = palette.locator("button[data-row-kind='page'][data-hit-field='body']", { hasText: PROSE_HIT.pageTitle });
  await expect(hit).toContainText("only body search can reach");
  await expect(hit).toContainText("A section");

  await hit.click();

  await expect(page.locator(PALETTE)).toBeHidden();
  await expect(page).toHaveURL(/01ABCDEF0123456789ABCDEFGH\?h=A(\+|%20)section/);
});

test("asks the live prose endpoint as the reader types", async ({ page }) => {
  await page.goto("/");
  const palette = await openPalette(page);

  const answered = page.waitForResponse(
    (res) => res.url().includes("/api/search-body") && res.request().method() === "GET",
  );
  await palette.locator("input").fill("reference");

  expect((await answered).status()).toBe(200);
});

test("the header search control opens the same palette", async ({ page }) => {
  // Below `sm` this button is icon-only (AUD-003), so its accessible name is the
  // only thing that names it — for a screen reader and for this test alike.
  await page.goto("/");

  await clickUntil(
    page.getByRole("button", { name: "Search wiki" }),
    page.locator(PALETTE),
  );

  await expect(page.locator(`${PALETTE} input`)).toBeFocused();
  await expect(page.locator(PALETTE)).toHaveCSS("animation-name", "none");
  const mac = await page.evaluate(() => navigator.platform.startsWith("Mac"));
  await expect(page.getByRole("button", { name: "Search wiki" }).locator("kbd")).toHaveText(mac ? "⌘K" : "Ctrl + K");
});
