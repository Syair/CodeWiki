import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations, buttonsSettled, MEMBER_READ_TIMEOUT } from "./helpers";

/**
 * Journey: a Workspace in its own place (COD-301). A Workspace has URLs of
 * its own (`/workspaces`, `/w/<id>/…`) and a shell of its own, never a
 * project's: two tabs keep their Workspaces whatever project is current, a
 * link from before keeps its Feature or External through the redirect, and an
 * id no Workspace holds is named rather than replaced.
 *
 * The suite's server reads the machine's registry, so this spec makes its two
 * Workspaces over the project under test in scratch folders, registers one
 * throwaway project to make current, and undoes all of it when done.
 */

type Registry = { projects: { path: string; projectId: string | null }[]; currentPath: string | null };

/** A well-formed Project id no registered wiki holds: the project a legacy link was written under, removed since. */
const REMOVED_PROJECT = `01M7E2E${"0".repeat(18)}R`;
/** `long` is the longest name a Workspace may have, as one unbroken word: nothing to wrap at. */
const NAMES = { a: "E2E routes alpha", b: "E2E routes beta", long: `E2E${"W".repeat(77)}` };

let origin: string;
let api: APIRequestContext;
let scratch: string;
let original: Registry;
let other: string;
const ids = { a: "", b: "", long: "" };

const write = (method: "post" | "delete", url: string, data: object) =>
  api[method](url, { data, headers: { Origin: origin } });

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await realpath(await mkdtemp(join(tmpdir(), "codewiki-e2e-workspace-routes-")));
  original = (await (await api.get("/api/projects")).json()) as Registry;
  for (const key of ["a", "b", "long"] as const) {
    const created = await write("post", "/api/workspaces", {
      name: NAMES[key],
      members: [original.currentPath],
      location: join(scratch, key),
    });
    expect(created.ok()).toBe(true);
    ids[key] = ((await created.json()) as { id: string }).id;
  }
  // A second project, to be made current while the Workspace tabs are open.
  other = join(scratch, "other-project");
  await mkdir(join(other, ".codewiki"), { recursive: true });
  await writeFile(
    join(other, ".codewiki", "only-page.mdx"),
    "---\ntitle: Other project page\ntype: overview\ngenerated_at_sha: abc123\n---\n\nA Page of a fixture project.\n",
    "utf8",
  );
  expect((await write("post", "/api/projects", { path: other })).ok()).toBe(true);
});

test.afterAll(async () => {
  if (original.currentPath) await write("post", "/api/projects/current", { path: original.currentPath });
  await write("delete", "/api/projects", { path: other });
  for (const id of Object.values(ids)) if (id) await write("delete", "/api/workspaces", { id });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

const url = (id: string, section = "") => `/w/${encodeURIComponent(id)}${section}`;

// Use the real checkout in these existing journeys. Measure visible content
// separately from a response header or the shell of a streamed screen.
async function openWorkspace(page: Page, screen: "overview" | "map", reload = false) {
  const start = Date.now();
  const options = { timeout: MEMBER_READ_TIMEOUT, waitUntil: "commit" as const };
  if (reload) await page.reload(options);
  else await page.goto(url(ids.a, screen === "map" ? "/map" : ""), options);
  const heading = screen === "map" ? `${NAMES.a}: Feature map` : NAMES.a;
  await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });
  const headingMs = Date.now() - start;
  const content = screen === "map" ? "[data-map-canvas-area]" : "[data-system-diagram]";
  await expect(page.locator(content)).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });
  console.log(`Workspace ${screen} ${reload ? "reload" : "open"} heading=${headingMs}ms diagram=${Date.now() - start}ms`);
}

/** Nothing of a project is drawn around a Workspace screen: no wiki tree and no project's actions. */
async function expectNoProjectShell(page: Page) {
  await expect(page.locator("#wiki-navigation")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Search wiki" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Create a new page" })).toHaveCount(0);
}

test("two tabs on two Workspaces each keep the Workspace their URL names, whatever project is current", async ({
  context,
}) => {
  // Four Overview renders and a cold dev compilation share this journey's budget.
  test.slow();
  const tabA = await context.newPage();
  const tabB = await context.newPage();
  await openWorkspace(tabA, "overview");
  await tabB.goto(url(ids.b), { timeout: MEMBER_READ_TIMEOUT });
  await expect(tabB.getByRole("heading", { level: 1, name: NAMES.b })).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });
  await expectNoProjectShell(tabA);

  // Another project becomes current; neither tab follows it.
  expect((await write("post", "/api/projects/current", { path: other })).ok()).toBe(true);
  await openWorkspace(tabA, "overview", true);
  await tabB.reload({ timeout: MEMBER_READ_TIMEOUT });
  await expect(tabB.getByRole("heading", { level: 1, name: NAMES.b })).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });

  // The shell's navigation stays in the tab's Workspace.
  const nav = tabA.getByRole("navigation", { name: "Workspace sections" });
  await expect(nav.getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "Projects" }).click();
  await expect(tabA).toHaveURL(new RegExp(`${url(ids.a, "/projects")}$`));
  await expect(tabA.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  await expectNoProjectShell(tabA);
  await expect(tabB).toHaveURL(new RegExp(`${url(ids.b)}$`));
});

test("a legacy Workspace map link keeps its Feature or External through the redirect, Back and a reload", async ({
  page,
}) => {
  // Four Map renders, each reading every member (MEMBER_READ_TIMEOUT), outlast the default budget on a hosted runner.
  test.slow();
  await openWorkspace(page, "map");
  const select = page.locator("a[href*='m='][href*='f=']").first();
  test.skip((await select.count()) === 0, "the wiki under test has no Feature on its map to select");
  const picked = new URL((await select.getAttribute("href"))!, origin).searchParams;
  const [m, f] = [picked.get("m")!, picked.get("f")!];

  // Followed from a page of the app, under a project this machine no longer holds.
  await page.goto("/workspaces", { timeout: MEMBER_READ_TIMEOUT });
  await page.goto(`/p/${REMOVED_PROJECT}/wiki/workspace/map?w=${encodeURIComponent(ids.a)}&m=${m}&f=${f}`, { timeout: MEMBER_READ_TIMEOUT });
  const canonical = `${url(ids.a, "/map")}?m=${m}&f=${f}`;
  await expect(page).toHaveURL(new RegExp(`${canonical.replace(/[?]/g, "\\?")}$`), { timeout: MEMBER_READ_TIMEOUT });
  await expect(page.locator("[data-selected-feature]")).toBeVisible();
  await openWorkspace(page, "map", true);
  await expect(page.locator("[data-selected-feature]")).toBeVisible();
  // The legacy URL left no entry of its own: Back is where the reader came from.
  await page.goBack({ timeout: MEMBER_READ_TIMEOUT });
  await expect(page).toHaveURL(/\/workspaces$/);

  const added = await write("post", `/api/workspaces/externals?id=${encodeURIComponent(ids.a)}`, {
    baseRevision: "none",
    key: "n8n:e2e-routes",
    kind: "workflow",
    name: "Routes workflow",
  });
  expect(added.ok()).toBe(true);
  await page.goto(`/wiki/workspace/map?w=${encodeURIComponent(ids.a)}&x=n8n%3Ae2e-routes`, { timeout: MEMBER_READ_TIMEOUT });
  await expect(page).toHaveURL(new RegExp(`${url(ids.a, "/map")}\\?x=n8n%3Ae2e-routes$`), { timeout: MEMBER_READ_TIMEOUT });
  await expect(page.locator("[data-selected-external='n8n:e2e-routes']")).toBeVisible();
});

test("a legacy Workspace link opens its Workspace with no project behind it, and one naming none opens the list", async ({
  page,
}) => {
  await page.goto(`/p/${REMOVED_PROJECT}/wiki/workspace?w=${encodeURIComponent(ids.b)}`);
  await expect(page).toHaveURL(new RegExp(`${url(ids.b)}$`));
  await expect(page.getByRole("heading", { level: 1, name: NAMES.b })).toBeVisible();

  await page.goto("/wiki/workspace");
  await expect(page).toHaveURL(/\/workspaces$/);
  await expect(page.getByRole("heading", { level: 1, name: "Workspaces" })).toBeVisible();
});

test("an id no Workspace holds is named as missing, and no other Workspace is opened in its place", async ({ page }) => {
  for (const missing of [url("no-such-workspace"), url("no-such-workspace", "/map")]) {
    await page.goto(missing);
    await expect(page.getByRole("heading", { level: 1, name: "This workspace is not on this machine" })).toBeVisible();
    await expect(page.getByText("no-such-workspace", { exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Workspace sections" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: NAMES.a })).toHaveCount(0);
    await expectNoProjectShell(page);
  }
  expect(await blockingViolations(page)).toEqual([]);
  await page.getByRole("link", { name: "See every workspace on this machine" }).click();
  await expect(page).toHaveURL(/\/workspaces$/);
});

const SCREENS = [
  { name: "list", path: () => "/workspaces", heading: "Workspaces" },
  { name: "overview", path: () => url(ids.a), heading: NAMES.a },
  { name: "map", path: () => url(ids.a, "/map"), heading: `${NAMES.a}: Feature map` },
  { name: "projects", path: () => url(ids.a, "/projects"), heading: "Projects" },
  { name: "settings", path: () => url(ids.a, "/settings"), heading: "Settings" },
  { name: "missing", path: () => url("no-such-workspace"), heading: "This workspace is not on this machine" },
];

for (const screen of SCREENS) {
  test(`the Workspace ${screen.name} screen has no serious accessibility violations and fits a narrow viewport`, async ({
    page,
  }) => {
    await page.goto(screen.path());
    await expect(page.getByRole("heading", { level: 1, name: screen.heading })).toBeVisible();
    await buttonsSettled(page);
    expect(await blockingViolations(page)).toEqual([]);
    if (process.env.CODEWIKI_SHOTS) {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: `screenshots/desktop-16-workspace-${screen.name}.png` });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("heading", { level: 1, name: screen.heading })).toBeVisible();
    if (screen.name !== "list" && screen.name !== "missing") {
      // The sections stay one tap away on a phone.
      const nav = page.getByRole("navigation", { name: "Workspace sections" });
      await expect(nav.getByRole("link", { name: "Settings" })).toBeVisible();
    }
    // Nothing pushes the page sideways: the Feature map scrolls inside its own frame.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await buttonsSettled(page);
    expect(await blockingViolations(page)).toEqual([]);
    if (process.env.CODEWIKI_SHOTS) {
      await page.screenshot({ path: `screenshots/mobile-16-workspace-${screen.name}.png` });
    }
  });
}

test("an id a URL would resolve as a dot segment keeps its own path to the named missing state", async ({ page }) => {
  for (const [legacy, canonical] of [
    ["/wiki/workspace?w=..", "/w/~.."],
    ["/wiki/workspace/map?w=..", "/w/~../map"],
    [`/p/${REMOVED_PROJECT}/wiki/workspace?w=.`, "/w/~."],
  ] as const) {
    const response = await page.request.get(legacy, { maxRedirects: 0 });
    expect(response.status()).toBe(308);
    expect(new URL(response.headers()["location"]!, origin).pathname).toBe(canonical);

    await page.goto(legacy);
    await expect(page).toHaveURL(new RegExp(`${canonical.replace(/[.]/g, "\\.")}$`));
    await expect(page.getByRole("heading", { level: 1, name: "This workspace is not on this machine" })).toBeVisible();
    await expect(page.locator("[data-workspace-missing] code")).toHaveText(canonical.includes("~..") ? ".." : ".");
  }
});

test("the project switcher on a Workspace screen offers no write into a project's wiki", async ({ page }) => {
  await page.goto("/workspaces");
  await expect(page.getByRole("heading", { level: 1, name: "Workspaces" })).toBeVisible();
  const toggle = page.getByRole("button", { name: /switch project/i });
  const panel = page.locator("[data-manage-elsewhere]");
  await expect(async () => {
    if (!(await panel.isVisible())) await toggle.click();
    await expect(panel).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: /^Edit wiki output location for / })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Migrate now|Create Project id/ })).toHaveCount(0);
  // Registry functions stay: each project can still be removed from the list.
  await expect(page.getByRole("button", { name: /^Remove / }).first()).toBeVisible();
  if (process.env.CODEWIKI_SHOTS) {
    // Checkout paths are this machine's: masked, as screenshots.spec.ts does.
    await page.screenshot({ path: "screenshots/desktop-16-workspace-switcher.png", mask: [page.locator("header .font-mono")] });
  }
});

test("removing the default project keeps a Workspace tab on its own URL", async ({ page }) => {
  // The removal is answered here, so the project under test stays registered for the other specs.
  let removed: unknown = null;
  await page.route("**/api/projects", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    removed = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true } });
  });
  const settings = url(ids.a, "/settings");
  await page.goto(settings);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  const toggle = page.getByRole("button", { name: /switch project/i });
  const panel = page.locator("[data-manage-elsewhere]");
  await expect(async () => {
    if (!(await panel.isVisible())) await toggle.click();
    await expect(panel).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  const registry = (await (await api.get("/api/projects")).json()) as { projects: { path: string; name: string }[]; currentPath: string };
  const shownByDefault = registry.projects.find((project) => project.path === registry.currentPath)!;
  await page.getByRole("button", { name: `Remove ${shownByDefault.name}`, exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();

  await expect.poll(() => removed).toEqual({ path: shownByDefault.path });
  // Still the Workspace's own screen: nothing sent the tab to the default project's reader.
  await page.waitForTimeout(1_500);
  expect(new URL(page.url()).pathname).toBe(settings);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

test("a Workspace name as long as allowed, in one word, fits each screen's content on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [path, region] of [
    [url(ids.long), "Workspace"],
    [url(ids.long, "/projects"), "Workspace projects"],
    [url(ids.long, "/settings"), "Workspace settings"],
    [url(ids.long, "/map"), "Workspace Feature map"],
  ] as const) {
    await page.goto(path);
    const content = page.getByRole("region", { name: region, exact: true });
    await expect(content.getByRole("heading", { level: 1 })).toBeVisible();
    // The content itself fits; a diagram may still pan inside its own frame.
    const overflow = await content.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, path).toBeLessThanOrEqual(1);
    if (process.env.CODEWIKI_SHOTS && !path.endsWith("/projects") && !path.endsWith("/settings")) {
      await page.screenshot({ path: `screenshots/mobile-16-workspace-long-name-${path.endsWith("/map") ? "map" : "overview"}.png` });
    }
  }
});

test("a project's own wiki is offered only where its Project id opens that checkout, not a twin bound to it", async ({
  page,
}) => {
  // Two checkouts of one project: the copy kept the id, and the id is bound to the copy.
  const twinId = `01M7E2E${"0".repeat(18)}T`;
  const twin = async (dir: string, title: string) => {
    await mkdir(join(dir, ".codewiki"), { recursive: true });
    await writeFile(
      join(dir, ".codewiki", "only-page.mdx"),
      `---\ntitle: ${title}\ntype: overview\ngenerated_at_sha: abc123\n---\n\nA Page of a fixture checkout.\n`,
      "utf8",
    );
    await writeFile(join(dir, ".codewiki", "policy.json"), JSON.stringify({ project: { id: twinId } }), "utf8");
    expect((await write("post", "/api/projects", { path: dir })).ok()).toBe(true);
  };
  const twinOriginal = join(scratch, "twin-original");
  const copy = join(scratch, "twin-copy");
  await twin(twinOriginal, "Twin original page");
  await twin(copy, "Twin copy page");
  try {
    expect((await write("post", "/api/projects/binding", { projectId: twinId, path: copy })).ok()).toBe(true);
    const registry = (await (await api.get("/api/projects")).json()) as { projects: { path: string; name: string }[] };
    const nameOf = (path: string) => registry.projects.find((project) => project.path === path)!.name;

    await page.goto("/workspaces");
    const toggle = page.getByRole("button", { name: /switch project/i });
    const panel = page.locator("[data-manage-elsewhere]");
    await expect(async () => {
      if (!(await panel.isVisible())) await toggle.click();
      await expect(panel).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 20_000 });

    const row = (path: string) => page.locator("li").filter({ has: page.getByRole("button", { name: `Remove ${nameOf(path)}`, exact: true }) });
    await expect(row(twinOriginal).getByRole("link")).toHaveCount(0);
    const why = row(twinOriginal).locator("[data-id-opens-elsewhere]");
    await expect(why).toContainText(copy);
    // Picking the original would open the shared id's URL, the copy's: nothing advises it.
    await expect(why).not.toContainText(/pick|switch to/i);
    const open = row(copy).getByRole("link", { name: `Open ${nameOf(copy)} to manage its wiki` });
    await expect(open).toHaveAttribute("href", `/p/${twinId}/wiki/features`);
    // The link does open the checkout it names.
    await open.click();
    await expect(page.locator("#wiki-navigation").getByRole("link", { name: "Twin copy page" })).toBeVisible({ timeout: 45_000 });
  } finally {
    for (const dir of [twinOriginal, copy]) await write("delete", "/api/projects", { path: dir });
  }
});

test("`/` reopens the last Workspace's Feature map, and the header switches Workspaces in one click", async ({
  page,
  context,
  baseURL,
}) => {
  test.slow();
  await page.goto(url(ids.a));
  await expect(page.getByRole("heading", { level: 1, name: NAMES.a })).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });
  // Remembered once the shell hydrates, which can follow the server-rendered heading.
  const remembered = async () => (await context.cookies()).find((c) => c.name === "codewiki-last-workspace")?.value;
  await expect.poll(remembered).toBe(encodeURIComponent(ids.a));

  await page.goto("/");
  await expect(page).toHaveURL(new RegExp(`${url(ids.a, "/map")}$`));
  await expect(page.getByRole("heading", { level: 1, name: `${NAMES.a}: Feature map` })).toBeVisible({
    timeout: MEMBER_READ_TIMEOUT,
  });

  const switcher = page.getByRole("button", { name: /^Switch workspace\./ });
  await expect(switcher).toHaveAccessibleName(`Switch workspace. Current workspace: ${NAMES.a}`);
  await switcher.click();
  await page.getByRole("link", { name: NAMES.b, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${url(ids.b, "/map")}$`));
  await expect(page.getByRole("heading", { level: 1, name: `${NAMES.b}: Feature map` })).toBeVisible({
    timeout: MEMBER_READ_TIMEOUT,
  });
  await page.goto("/");
  await expect(page).toHaveURL(new RegExp(`${url(ids.b, "/map")}$`));

  // Choosing a project in the project switcher says the reader wants a project at `/` again.
  await page.getByRole("button", { name: /switch project/i }).click();
  await page.getByRole("button").filter({ hasText: original.currentPath! }).first().click();
  await expect(page).not.toHaveURL(/\/w\//);
  await page.goto("/");
  await expect(page).not.toHaveURL(/\/w\//);

  // A remembered Workspace this machine no longer lists falls back to the project.
  await context.addCookies([{ name: "codewiki-last-workspace", value: "no-such-workspace", url: baseURL! }]);
  await page.goto("/");
  await expect(page).not.toHaveURL(/\/w\//);
});
