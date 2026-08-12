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

test("writes the narrowed-down view into the URL, and reads it back", async ({
  page,
}) => {
  // Only `?focus=` used to be addressable (AUD-012). Everything else was local
  // state, so the view someone reached after five interactions could not be
  // linked, bookmarked, or even survive a reload — on the one route whose whole
  // purpose is exploring.
  await page.goto("/wiki/graph");

  await page.getByRole("button", { name: /shared-citation/i }).click();
  await page.getByPlaceholder(/find a page or file/i).fill("auth");
  // A type filter, by clicking one of the legend entries off.
  await page.getByRole("button", { name: /^Flow/ }).click();

  await expect(page).toHaveURL(/[?&]q=auth\b/);
  await expect(page).toHaveURL(/[?&]overlap=1\b/);
  await expect(page).toHaveURL(/[?&]types=/);
  const shared = page.url();

  // The URL is the state: arriving cold at it reproduces the same view.
  await page.goto(shared);

  await expect(page.getByPlaceholder(/find a page or file/i)).toHaveValue("auth");
  await expect(page.getByRole("button", { name: /shared-citation on/i })).toBeVisible();
  expect(page.url()).toBe(shared);
});

test("keeps an untouched graph at a clean URL", async ({ page }) => {
  // Defaults are omitted, so the plain route does not accumulate a query string
  // and a shared link only carries what the sender actually changed.
  await page.goto("/wiki/graph");
  await expect(page.locator("main canvas").first()).toBeVisible();

  expect(new URL(page.url()).search).toBe("");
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

test("unmounts cleanly after the force layout settles", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/wiki/graph");
  await expect(page.locator("main canvas").first()).toBeVisible();

  // The checked-in graph reaches its 600-pass ceiling inside this window.
  // Navigate through Next's client router so React runs the GraphCanvas effect
  // cleanup after the layout's own natural stop path has already killed it.
  await page.waitForTimeout(5_000);
  await page.getByRole("link", { name: "Plan pages" }).click();
  await expect(page).toHaveURL(/\/wiki\/plan/);

  expect(errors).toEqual([]);
});

test("opens a filtered link without a hydration mismatch", async ({ page }) => {
  // The state has to be parsed on the server and handed down. Deriving it from
  // `window.location` in the client component looked like it worked — the view
  // was right — while React threw the whole tree away and rebuilt it, because the
  // server had rendered an unfiltered graph.
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/wiki/graph?q=auth&overlap=1&types=flow,module");
  await expect(page.locator("main canvas").first()).toBeVisible();
  await expect(page.getByPlaceholder(/find a page or file/i)).toHaveValue("auth");

  expect(errors).toEqual([]);
});
