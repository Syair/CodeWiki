import { projectUrl } from "./helpers";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * Automated accessibility scan of the routes a reader actually lands on.
 *
 * axe catches the machine-checkable class of problem — an unlabelled control, a
 * heading level jumped, contrast below threshold, an `aria-hidden` element left
 * in the tab order. That is a floor, not a ceiling: it cannot tell you the
 * sidebar is unreachable on a phone or that a click-to-edit field ignores the
 * keyboard, which is why the journey specs exist alongside it.
 *
 * Scoped to `serious` and `critical`. A scan that reports everything gets
 * switched off the first time someone needs to ship; one that reports what would
 * actually stop a user stays on.
 */

/**
 * The blocking violations on the current page, each rendered down to something
 * you can act on without opening a trace: the rule, the element, and axe's own
 * account of why it failed.
 */
async function blockingViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();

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

const ROUTES = [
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
  // component library those pages are built from.
  await page.goto("/");
  await expect(page).toHaveURL(/\/wiki\//);

  expect(await blockingViolations(page)).toEqual([]);
});
