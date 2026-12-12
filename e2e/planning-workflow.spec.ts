import { expect, test, type Locator, type Page } from "@playwright/test";
import { emptyUsage } from "../src/lib/agents/token-usage";
import { projectUrl } from "./helpers";

test.use({ hasTouch: true });

/** Real reader and history, mocked Agent and mutation routes. No billable calls. */
async function interceptPlanning(page: Page, configured = true) {
  const starts: { intent: unknown; pageBudget: number }[] = [];
  const controls = { configured, starts };
  let phase = "idle";
  await page.route("**/api/agents*", route => route.fulfill({ json: { agents: controls.configured
    ? [{ id: "codex", name: "Codex", transport: "cli", available: true, version: null }]
    : [] } }));
  await page.route("**/api/outline/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/start")) {
      starts.push(route.request().postDataJSON());
      phase = "surveying";
    } else if (path.endsWith("/cancel")) {
      phase = "idle";
    }
    return route.fulfill({ json: {
      phase, projectPath: "test", surveyMarkdown: "", outlineErrors: [], draftPages: [], batch: [],
      existingPages: [], planningDecisions: [], hiddenDraftPages: {}, tokenUsage: emptyUsage(),
    } });
  });
  return controls;
}

test("an Area survives history, setup, reload and a budget change without starting a run", async ({ page }) => {
  test.setTimeout(150_000);
  const controls = await interceptPlanning(page, false);
  await page.goto(await projectUrl(page, "/wiki/plan?scope=area&slug=billing"));
  const form = page.getByRole("region", { name: "Planning setup" });
  const start = form.getByRole("button", { name: /Start Area planning.*billing.*16/ });
  await form.getByRole("button", { name: "16", exact: true }).click();
  await expect(start).toBeDisabled();
  await form.getByRole("link", { name: "Open Model setup" }).click();
  await expect(page.getByRole("heading", { name: "Model setup" })).toBeVisible();
  controls.configured = true;
  await page.getByRole("link", { name: "Return to task" }).click();
  await expect(start).toBeEnabled();
  await page.reload();
  await expect(start).toBeEnabled();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Model setup" })).toBeVisible();
  await page.goForward();
  await expect(start).toBeEnabled();
  expect(controls.starts).toEqual([]);
  await start.click();
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  expect(controls.starts).toEqual([expect.objectContaining({ intent: { kind: "area", slug: "billing" }, pageBudget: 16 })]);
});

async function reachable(control: Locator) {
  return control.evaluate(el => {
    const box = el.getBoundingClientRect();
    const center = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth && el.contains(center);
  });
}

for (const [width, height, scale] of [[375, 667, 1], [390, 844, 1], [1366, 768, 1], [1366, 768, 2]]) {
  test.describe(`Planning at ${width}x${height}, ${scale * 100}%`, () => {
    // Browser zoom halves the CSS viewport and doubles the device scale.
    test.use({ viewport: { width: width / scale, height: height / scale }, deviceScaleFactor: scale });
    test("wheel, touch and Tab reach setup and start, then Cancel returns to the same scope", async ({ page }) => {
      test.setTimeout(120_000);
      const { starts } = await interceptPlanning(page);
      await page.goto(await projectUrl(page, "/wiki/plan?scope=coverage"));
      const form = page.getByRole("region", { name: "Planning setup" });
      const setup = form.getByRole("link", { name: "Open Model setup" });
      const start = form.getByRole("button", { name: /Start Coverage planning.*8/ });
      await expect(start).toBeEnabled();
      const reset = () => form.evaluate(el => { el.scrollTop = 0; });
      const box = (await form.boundingBox())!;
      const x = Math.floor(box.x + box.width / 2);
      const y = Math.floor(box.y + box.height * 0.7);
      const cdp = await page.context().newCDPSession(page);
      for (const control of [setup, start]) {
        await reset();
        await page.mouse.move(x, y);
        for (let i = 0; i < 24 && !(await reachable(control)); i++) {
          await page.mouse.wheel(0, 90);
          await page.waitForTimeout(45);
        }
        expect(await reachable(control), "wheel").toBe(true);
        await reset();
        for (let i = 0; i < 12 && !(await reachable(control)); i++) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          for (let dy = 20; dy <= 120; dy += 20) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - dy }] });
          }
          await page.waitForTimeout(90);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        }
        expect(await reachable(control), "touch").toBe(true);
        await reset();
        await form.focus();
        for (let i = 0; i < 20 && !(await control.evaluate(el => el === document.activeElement)); i++) {
          await page.keyboard.press("Tab");
        }
        await expect(control).toBeFocused();
        expect(await reachable(control), "Tab").toBe(true);
      }
      expect(starts).toEqual([]);
      await page.keyboard.press("Enter");
      const cancel = page.getByRole("button", { name: "Cancel", exact: true });
      await expect(cancel).toBeEnabled();
      expect(await reachable(cancel)).toBe(true);
      await cancel.tap();
      await expect(start).toBeEnabled();
      expect(starts).toHaveLength(1);
    });
  });
}

test("blur followed by approval cannot race the edit or queue an old title", async ({ page }) => {
  await interceptPlanning(page);
  let revision = "a".repeat(64);
  let title = "Original proposal";
  const approvals: unknown[] = [];
  const review = () => ({
    phase: "review", reviewRevision: revision, projectPath: "test", existingPages: [],
    planningDecisions: [], draftPages: [{ id: "a", origin: "agent", title, type: "flow",
      purpose: "Show the process", topic: "Submission", candidate_references: [] }],
    surveyMarkdown: "", batch: [], tokenUsage: emptyUsage(),
  });
  await page.route("**/api/outline/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/edit")) {
      const edit = route.request().postDataJSON();
      expect(edit.reviewRevision).toBe(revision);
      await new Promise(resolve => setTimeout(resolve, 1_150));
      title = edit.title;
      revision = "b".repeat(64);
    } else if (path.endsWith("/approve")) approvals.push(route.request().postDataJSON());
    return route.fulfill({ json: review() });
  });
  await page.goto(await projectUrl(page, "/wiki/plan"));
  await page.getByTitle("Rename this page").click();
  const field = page.getByRole("textbox", { name: "Page title" });
  await field.fill("Reviewed proposal");
  const approve = page.getByRole("button", { name: "Approve 1 page" });
  const box = (await approve.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(approve).toBeDisabled();
  expect(approvals).toEqual([]);
  await expect(page.getByTitle("Rename this page")).toHaveText("Reviewed proposal");
  expect(approvals).toEqual([]);
  await approve.click();
  await expect.poll(() => approvals).toEqual([expect.objectContaining({ pageIds: ["a"], reviewRevision: revision })]);
});
