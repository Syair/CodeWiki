import { projectUrl } from "./helpers";
import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// Browser contract tests intercept the settings API so they never change a user's
// credentials/configuration or call a paid model. Server persistence and the real
// Jev wire contract are exercised separately by route/adapter integration tests.
test("configures the decision pilot, preserves selection on reload, and has accessible controls", async ({ page }) => {
  let settings = { version: 2, provider: "typesafe", model: "jev-1.13.0",
    tasks: { consolidation: "off", frontierAlias: "off", scoutContext: "off" } };
  let credential = { configured: false, source: null as string | null };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/agents", (route) => route.fulfill({ json: { agents: [] } }));
  await page.route("**/api/decisions", async (route) => {
    if (route.request().method() === "PUT") settings = route.request().postDataJSON();
    await route.fulfill({ json: { settings, credential, history: [], providers: [{ id: "typesafe", name: "TypeSafe", credentialEnv: "TYPESAFE_API_KEY", models: [{ id: "jev-1.13.0", name: "Jev 1.13.0" }] }] } });
  });
  await page.route("**/api/decisions/typesafe-credential", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ apiKey: "test-key-never-sent-to-a-provider" });
    credential = { configured: true, source: "stored" };
    await route.fulfill({ json: { credential } });
  });
  await page.goto(await projectUrl(page, "/wiki/models"));
  const panel = page.getByRole("region", { name: "Decision acceleration", exact: true });
  const frontier = panel.getByLabel("Planning · Handoff matching", { exact: true });
  const scout = panel.getByLabel("Planning · Scout context", { exact: true });
  const consolidate = panel.getByLabel("Consolidate review", { exact: true });
  await expect(frontier.locator('option[value="shadow"]')).toHaveJSProperty("disabled", true);
  await expect(consolidate).toHaveValue("off");
  const key = panel.getByLabel("API key", { exact: true });
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("test-key-never-sent-to-a-provider");
  await panel.getByRole("button", { name: "Save key" }).click();
  await expect(frontier.locator('option[value="shadow"]')).toHaveJSProperty("disabled", false);
  await frontier.selectOption("shadow");
  await expect(frontier).toHaveValue("shadow");
  await scout.selectOption("active");
  await expect(scout).toHaveValue("active");
  expect(settings.tasks).toEqual({ consolidation: "off", frontierAlias: "shadow", scoutContext: "active" });
  await expect(panel.getByText(/thresholds have not been calibrated/)).toBeVisible();
  await page.reload();
  await expect(frontier).toHaveValue("shadow");
  await expect(scout).toHaveValue("active");
  await expect(consolidate).toHaveValue("off");
  await expect(panel.getByLabel("Replace stored key")).toHaveValue("");
  const accessibility = await new AxeBuilder({ page }).include('[aria-labelledby="decision-setup-title"]').analyze();
  expect(accessibility.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  await panel.screenshot({ path: "screenshots/decision-setup.png" });
  expect(errors).toEqual([]);
});

test("accelerated review still waits for explicit structural approval", async ({ page }) => {
  const operations: string[] = [];
  const ref = (id: string) => ({ id, title: id, purpose: id, slug: id, url: `/wiki/${id}` });
  await page.route("**/api/agents", (route) => route.fulfill({ json: { agents: [] } }));
  await page.route("**/api/consolidate", async (route) => {
    if (route.request().method() === "POST") {
      const { op } = route.request().postDataJSON(); operations.push(op);
      expect(op).toBe("judge");
      await route.fulfill({ json: { ok: true, verdicts: [{ kind: "merge", id: "Child", target: "Parent", verdict: "flag", reason: "The destination is narrower than the page being placed under it." }],
        decision: { outcome: "accelerated", mode: "active", model: "jev-1.13.0", decisionMs: 140 } } });
    } else {
      await route.fulfill({ json: { status: { due: true, currentCount: 12, sinceCount: 7, baseline: 5, threshold: 5 },
        decisionReview: { enabled: true, mode: "active", available: true },
        proposal: { merges: [{ keep: ref("Parent"), dissolve: ref("Child"), crossCategory: false, score: 0.8, sharedRefs: ["source.ts"], keepCategory: null, dissolveCategory: null }], reparents: [] } } });
    }
  });
  await page.goto(await projectUrl(page, "/wiki/consolidate"));
  await page.getByRole("button", { name: "Review candidates" }).click();
  await expect(page.getByText(/jev-1.13.0 supplied all verdicts/)).toBeVisible();
  await expect(page.getByText(/The destination is narrower/)).toBeVisible();
  expect(operations).toEqual(["judge"]);
  await expect(page.getByRole("checkbox").first()).not.toBeChecked();
});
