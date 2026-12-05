import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations, projectUrl } from "./helpers";

/**
 * Journey: a Workspace's **External**s (COD-287). A person adds an External
 * on the Workspace Feature map, sees it drawn there as its own box outside
 * every member's frame, edits it, is refused a second one with the same key,
 * and removes it; each change lands in `workspace-map.json` at the
 * Workspace's save location. A file of a newer version is reported and left
 * as it is.
 *
 * The suite's server reads the machine's registry, so this spec registers two
 * scratch checkouts and a workspace over them, saved in the same scratch
 * folder, and removes all three when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
const paths: string[] = [];
const made: string[] = [];

/** A Feature map of one Feature, written as a person would commit it. */
function featureMap(mapId: string, featureId: string, name: string) {
  return JSON.stringify({
    schemaVersion: 3,
    mapId,
    appScope: "A shop.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [
      {
        featureId,
        name,
        handsOverTo: [],
        userGoal: `Goal of ${name}.`,
        actor: "A shopper",
        expectedOutcome: `Outcome of ${name}.`,
        boundary: `Boundary of ${name}.`,
        nonGoals: [],
        domainId: null,
        evidence: [{ reference: { kind: "file", path: "package.json" }, capture: { state: "uncaptured" } }],
        pages: [],
        stateCharts: { applicability: "not-applicable", reason: "One step." },
      },
    ],
    retiredFeatures: [],
  });
}

/** Register a scratch checkout whose wiki has a Project id and a Feature map of one Feature. */
async function checkout(name: string, mapId: string, featureId: string, feature: string): Promise<string> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  const added = await api.post("/api/projects", { data: { path, name }, headers: { Origin: origin } });
  expect(added.ok()).toBe(true);
  paths.push(path);
  const minted = await api.post("/api/projects/id", { data: { path }, headers: { Origin: origin } });
  expect(minted.ok()).toBe(true);
  await writeFile(join(path, ".codewiki", "feature-map.json"), featureMap(mapId, featureId, feature));
  return path;
}

async function workspace(name: string, members: string[], folder: string): Promise<string> {
  const created = await api.post("/api/workspaces", {
    data: { name, members, location: folder },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  made.push(id);
  return id;
}

let members: string[];

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-externals-"));
  members = [
    await checkout("shop-web", "01M9EX00000000000000000M0A", "01M9EX0000000000000000000A", "Check out"),
    await checkout("shop-api", "01M9EX00000000000000000M0B", "01M9EX0000000000000000000B", "Create an order"),
  ];
});

test.afterAll(async () => {
  for (const id of made) await api.delete("/api/workspaces", { data: { id }, headers: { Origin: origin } });
  for (const path of paths) await api.delete("/api/projects", { data: { path }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

/** Click the button that opens the form until it is there: a click the instant a route paints can land before hydration. */
async function openAddForm(page: Page) {
  const form = page.getByRole("form", { name: "Add an External" });
  await expect(async () => {
    if (!(await form.isVisible())) await page.getByRole("button", { name: "Add External" }).click();
    await expect(form).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return form;
}

const savedExternals = async (folder: string) =>
  (JSON.parse(await readFile(join(folder, "workspace-map.json"), "utf8")) as { externals: unknown[] }).externals;

test("an External is added on the Workspace Feature map, drawn as its own box, edited, kept unique and removed", async ({
  page,
}) => {
  const folder = join(scratch, "shop");
  const id = await workspace("E2E externals", members, folder);
  const mapUrl = await projectUrl(page, `/wiki/workspace/map?w=${encodeURIComponent(id)}`);
  await page.goto(mapUrl);
  await expect(page.getByRole("heading", { level: 1, name: "E2E externals: Feature map" })).toBeVisible();
  await expect(page.locator("[data-alone-box='shop-web']")).toBeVisible();
  const editor = page.locator("[data-externals-editor]");
  await expect(editor.locator("[data-no-externals]")).toBeVisible();

  const form = await openAddForm(page);
  await form.getByLabel("Key").fill("n8n:order-sync");
  await form.getByLabel("Kind").selectOption({ label: "Workflow" });
  await form.getByLabel("Name").fill("Order sync");
  await form.getByLabel("Note").fill("Pulls new orders from the shop every hour and pushes them to the ERP.");
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await editor.screenshot({ path: "screenshots/desktop-15-workspace-external-editor.png" });
  }
  await form.getByRole("button", { name: "Add External" }).click();

  // Drawn on the map as its own box, outside every member's frame, and heard as a sentence.
  const box = page
    .getByRole("list", { name: "Externals on the map" })
    .getByRole("link", { name: "External Order sync: workflow, key n8n:order-sync." });
  await expect(box).toBeVisible();
  await expect(page.locator("[data-member-frame] [data-external-box]")).toHaveCount(0);
  expect(await savedExternals(folder)).toEqual([
    {
      key: "n8n:order-sync",
      kind: "workflow",
      name: "Order sync",
      note: "Pulls new orders from the shop every hour and pushes them to the ERP.",
    },
  ]);

  // The keyboard reaches the box, and it selects the External: its panel leads to its entry.
  await box.focus();
  await expect(box).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/[?&]x=n8n%3Aorder-sync/);
  await expect(page.locator("[data-selected-external='n8n:order-sync']")).toContainText("No Connection reaches it.");
  expect(await blockingViolations(page)).toEqual([]);

  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator("[data-flow-diagram]").screenshot({ path: "screenshots/desktop-16-workspace-map-external.png" });
    await page.screenshot({ path: "screenshots/desktop-16b-workspace-map-external-page.png", fullPage: true });
  }

  // A second External with the same key is refused, and the file keeps one.
  const again = await openAddForm(page);
  await again.getByLabel("Key").fill("n8n:order-sync");
  await again.getByLabel("Name").fill("Another order sync");
  await again.getByRole("button", { name: "Add External" }).click();
  await expect(again.getByRole("alert")).toHaveText(
    "This Workspace already has an External with the key n8n:order-sync (Order sync). A key names one External; pick another.",
  );
  expect(await savedExternals(folder)).toHaveLength(1);
  await again.getByRole("button", { name: "Cancel" }).click();

  // Edit: the name and kind change, the key does not.
  await editor.getByRole("button", { name: "Edit Order sync" }).click();
  const edit = page.getByRole("form", { name: "Edit Order sync" });
  await expect(edit.getByLabel("Key")).toHaveAttribute("readonly", "");
  await edit.getByLabel("Name").fill("Order sync job");
  await edit.getByLabel("Kind").selectOption({ label: "Scheduler" });
  await edit.getByRole("button", { name: "Save External" }).click();
  await expect(
    page.getByRole("list", { name: "Externals on the map" }).getByRole("link", {
      name: "External Order sync job: scheduler, key n8n:order-sync.",
    }),
  ).toBeVisible();

  // The Workspace's diagram counts it.
  await page.goto(await projectUrl(page, `/wiki/workspace?w=${encodeURIComponent(id)}`));
  await expect(page.locator("[data-external-count='1']")).toContainText("1 External outside every member");

  // Remove it, once confirmed: the box goes and the file holds none.
  await page.goto(mapUrl);
  await expect(async () => {
    const dialog = page.getByRole("alertdialog");
    if (!(await dialog.isVisible())) await editor.getByRole("button", { name: "Remove Order sync job" }).click();
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove External" }).click();
  await expect(page.getByRole("list", { name: "Externals on the map" })).toHaveCount(0);
  await expect(editor.locator("[data-no-externals]")).toBeVisible();
  expect(await savedExternals(folder)).toEqual([]);
});

test("a workspace-map.json of a newer version is reported, offers no change, and is left as it is", async ({ page }) => {
  const folder = join(scratch, "newer");
  const id = await workspace("E2E externals newer", members, folder);
  const bytes = '{ "schemaVersion": 4, "externals": [], "connections": [] }\n';
  await writeFile(join(folder, "workspace-map.json"), bytes);

  await page.goto(await projectUrl(page, `/wiki/workspace/map?w=${encodeURIComponent(id)}`));
  const problem = page.locator("[data-externals-problem]");
  await expect(problem).toContainText("written by a newer CodeWiki (schemaVersion 4; this one reads 3)");
  await expect(page.getByRole("button", { name: "Add External" })).toHaveCount(0);
  // The members are still drawn.
  await expect(page.locator("[data-member-frame='shop-web']")).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  // A write is refused too, so not even a crafted request replaces it.
  const refused = await api.post(`/api/workspaces/externals?id=${encodeURIComponent(id)}`, {
    data: { baseRevision: "none", key: "stripe", kind: "third-party-api", name: "Stripe" },
    headers: { Origin: origin },
  });
  expect(refused.status()).toBe(409);
  expect(await readFile(join(folder, "workspace-map.json"), "utf8")).toBe(bytes);

  await page.goto(await projectUrl(page, `/wiki/workspace?w=${encodeURIComponent(id)}`));
  await expect(page.locator("[data-system-diagram]")).toContainText("written by a newer CodeWiki");
});
