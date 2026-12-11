import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations, MEMBER_READ_TIMEOUT } from "./helpers";

/**
 * Journey: a Workspace's save location (COD-286). A Workspace is created
 * with the exact path of a folder, which holds its `workspace.json`; it opens
 * from that folder, moves to another, and a folder that is gone or holds a
 * corrupt file is a named gap whose bytes are kept.
 *
 * The suite's server reads the machine's registry, so every save location is
 * a scratch folder and every workspace this spec makes is deleted when done.
 */

type Registry = { projects: { path: string; name: string }[]; currentPath: string | null };

let origin: string;
let api: APIRequestContext;
let scratch: string;
let current: { path: string; name: string };
const made: string[] = [];

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-save-location-"));
  const registry = (await (await api.get("/api/projects")).json()) as Registry;
  current = registry.projects.find((p) => p.path === registry.currentPath)!;
});

test.afterAll(async () => {
  for (const id of made) await api.delete("/api/workspaces", { data: { id }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

/**
 * Click the button that opens a save-location form until the form is there:
 * a click the instant a route paints can land before hydration and do nothing.
 */
async function openForm(page: Page, button: string): Promise<void> {
  const field = page.getByLabel("Save location", { exact: true });
  await expect(async () => {
    if (!(await field.isVisible())) await page.getByRole("button", { name: button, exact: true }).click();
    await expect(field).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

const workspaceIdOf = (url: string): string => decodeURIComponent(/\/w\/([^/?#]+)/.exec(new URL(url).pathname)?.[1] ?? "");

test("a Workspace is created in the folder typed, opens from it, and moves to another", async ({ page }) => {
  // Three Overview renders, each reading every member (MEMBER_READ_TIMEOUT), outlast the default budget on a hosted runner.
  test.slow();
  const saved = join(scratch, "saved");
  const moved = join(scratch, "moved");

  await page.goto("/workspaces", { timeout: MEMBER_READ_TIMEOUT });
  await openForm(page, "New workspace");
  await page.getByLabel("Name", { exact: true }).fill("E2E save location");
  await page
    .getByRole("group", { name: "Projects" })
    .locator("label")
    .filter({ hasText: current.path })
    .getByRole("checkbox")
    .check();
  const location = page.getByLabel("Save location", { exact: true });
  await expect(location).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    // The project list names this machine's checkouts: masked, as screenshots.spec.ts does.
    await page.locator("form").filter({ has: location }).screenshot({
      path: "screenshots/desktop-13-workspace-save-location.png",
      mask: [page.getByRole("group", { name: "Projects" }).locator(".font-mono")],
    });
  }

  // A folder that does not exist yet is created.
  await location.fill(saved);
  await page.getByRole("button", { name: "Create workspace" }).click();
  // The new Workspace opens at its own URL, once its Overview has answered.
  await expect(page).toHaveURL(/\/w\/[^/]+$/, { timeout: MEMBER_READ_TIMEOUT });
  const id = workspaceIdOf(page.url());
  made.push(id);
  await expect(page.getByRole("heading", { level: 1, name: "E2E save location" })).toBeVisible();
  await page.goto(`/w/${encodeURIComponent(id)}/settings`, { timeout: MEMBER_READ_TIMEOUT });
  await expect(page.locator("[data-save-location] [data-location-path]")).toHaveText(saved);
  const definition = JSON.parse(await readFile(join(saved, "workspace.json"), "utf8")) as Record<string, unknown>;
  expect(definition).toMatchObject({ version: 1, id, name: "E2E save location" });

  // Opened afresh, it is read from the folder.
  await page.goto(`/w/${encodeURIComponent(id)}`, { timeout: MEMBER_READ_TIMEOUT });
  await expect(page.getByRole("heading", { name: "Search E2E save location" })).toBeVisible();
  await expect(page.getByRole("searchbox")).toBeVisible();

  await page.goto(`/w/${encodeURIComponent(id)}/settings`, { timeout: MEMBER_READ_TIMEOUT });
  await openForm(page, "Move");
  await page.getByLabel("Save location", { exact: true }).fill(moved);
  await page.getByRole("button", { name: "Move workspace" }).click();
  await expect(page.locator("[data-save-location] [data-location-path]")).toHaveText(moved);
  expect(JSON.parse(await readFile(join(moved, "workspace.json"), "utf8"))).toEqual(definition);
  await expect(stat(join(saved, "workspace.json"))).rejects.toThrow();
  await page.goto(`/w/${encodeURIComponent(id)}`, { timeout: MEMBER_READ_TIMEOUT });
  await expect(page.getByRole("heading", { name: "Search E2E save location" })).toBeVisible();
});

test("a save location holding a corrupt workspace.json, or gone, is a named gap, and its bytes are kept", async ({
  page,
}) => {
  const folder = join(scratch, "gap");
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E save location gap", members: [current.path], location: folder },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  made.push(id);
  const bytes = '{ "version": 1, "name": "E2E save location gap", "members": [ trunc';
  await writeFile(join(folder, "workspace.json"), bytes, "utf8");

  await page.goto(`/w/${encodeURIComponent(id)}`);
  const gap = page.locator("[data-location-gap='corrupt']");
  await expect(gap.getByRole("heading", { name: /cannot be used/ })).toBeVisible();
  await expect(gap).toContainText(join(folder, "workspace.json"));
  // The shell still names the Workspace the URL asked for, and nothing of another one.
  await expect(page.getByRole("navigation", { name: "Workspace sections" })).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Rename", exact: true })).toHaveCount(0);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: "screenshots/desktop-14-workspace-save-location-gap.png" });
  }
  expect(await readFile(join(folder, "workspace.json"), "utf8")).toBe(bytes);

  // Its Feature map names the same gap rather than failing.
  await page.goto(`/w/${encodeURIComponent(id)}/map`);
  await expect(page.locator("[data-location-gap='corrupt']")).toBeVisible();

  await rm(folder, { recursive: true, force: true });
  await page.goto(`/w/${encodeURIComponent(id)}`);
  await expect(page.locator("[data-location-gap='folder-missing']").getByRole("heading", { name: "Save location is gone" })).toBeVisible();
  // Nothing recreated the folder.
  await expect(stat(folder)).rejects.toThrow();
});
