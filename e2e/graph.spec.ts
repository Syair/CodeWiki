import { expect, test } from "@playwright/test";

/**
 * Journey 4 — explore the wiki's shape. The graph is the route with the most
 * client-side machinery (a WebGL canvas, a layout pass, a search index), so it is
 * also the one most likely to break in a way no unit test sees: a render error
 * here leaves a blank canvas and a green suite.
 */

test("renders the graph and opens a node from search", async ({ page }) => {
  await page.goto("/wiki/graph");

  // The route is a full-bleed canvas with a visually hidden h1 (AUD-010).
  await expect(page.locator("main h1")).toHaveText("Page graph");
  await expect(page.locator("main canvas").first()).toBeVisible();

  const search = page.getByPlaceholder(/find a page or file/i);
  await search.fill("e");

  const hit = page.locator("main ul li button").first();
  await expect(hit).toBeVisible();
  await hit.click();

  // Selecting a node reveals its detail panel rather than navigating away.
  await expect(page).toHaveURL(/\/wiki\/graph/);
});

test("boots without a console error", async ({ page }) => {
  // The graph initialises WebGL, a force layout, and the drift overlay. Any of
  // those failing is silent in the UI and loud in the console — including a CSP
  // violation, which is how a header change (AUD-009) would show up here.
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/wiki/graph");
  await expect(page.locator("main canvas").first()).toBeVisible();

  expect(errors).toEqual([]);
});
