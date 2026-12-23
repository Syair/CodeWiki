import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations, buttonsSettled, MEMBER_READ_TIMEOUT } from "./helpers";

/**
 * Journey: a Workspace's focused screens (COD-302). The Overview opens search
 * on its own screen, the query lives in the URL, a search started in one
 * Workspace never lands in another's screen, and every screen is reachable by
 * keyboard and on a phone.
 *
 * The suite's server reads the machine's registry, so this spec registers one
 * throwaway project, makes two Workspaces in scratch folders, and undoes all
 * of it when done.
 */

type Registry = { projects: { path: string; name: string }[]; currentPath: string | null };

const NAMES = { a: "E2E screens alpha", b: "E2E screens beta" };
/** A word only the throwaway project's Page holds. */
const WORD = "quokkafixture";
/** The throwaway project's Project id, so its results open under it. A fixture's, never minted by the app. */
const OTHER_ID = `01M7E2E${"0".repeat(18)}S`;

let origin: string;
let api: APIRequestContext;
let scratch: string;
let current: { path: string; name: string };
let other: { path: string; name: string };
const ids = { a: "", b: "" };

const write = (method: "post" | "delete", url: string, data: object) =>
  api[method](url, { data, headers: { Origin: origin } });

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await realpath(await mkdtemp(join(tmpdir(), "codewiki-e2e-workspace-screens-")));
  const before = (await (await api.get("/api/projects")).json()) as Registry;
  current = before.projects.find((project) => project.path === before.currentPath)!;
  const path = join(scratch, "screens-other");
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(
    join(path, ".codewiki", "only-page.mdx"),
    `---\ntitle: Screens fixture page\ntype: overview\ngenerated_at_sha: abc123\n---\n\nThe ${WORD} lives only here.\n`,
    "utf8",
  );
  await writeFile(join(path, ".codewiki", "policy.json"), JSON.stringify({ project: { id: OTHER_ID } }), "utf8");
  expect((await write("post", "/api/projects", { path })).ok()).toBe(true);
  const after = (await (await api.get("/api/projects")).json()) as Registry;
  other = after.projects.find((project) => project.path === path)!;
  for (const [key, members] of [
    ["a", [current.path]],
    ["b", [other.path]],
  ] as const) {
    const created = await write("post", "/api/workspaces", { name: NAMES[key], members, location: join(scratch, key) });
    expect(created.ok()).toBe(true);
    ids[key] = ((await created.json()) as { id: string }).id;
  }
});

test.afterAll(async () => {
  for (const id of Object.values(ids)) if (id) await write("delete", "/api/workspaces", { id });
  await write("delete", "/api/projects", { path: other.path });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

const url = (id: string, section = "") => `/w/${encodeURIComponent(id)}${section}`;

/** One reader action. A GET form can submit even before hydration. */
async function search(page: Page, query: string) {
  const field = page.getByRole("search").getByRole("searchbox");
  await field.fill(query);
  await field.press("Enter");
}

test("the Overview opens search on its own screen, with the query in the URL, Back and reload", async ({ page }) => {
  await page.goto(url(ids.b));
  await expect(page.getByRole("heading", { level: 1, name: NAMES.b })).toBeVisible();
  await expect(page.getByRole("list", { name: "Projects at a glance" }).getByRole("listitem")).toHaveCount(1);
  // Wait for the router to register the initial entry. Retrying Enter while
  // the first request is pending would test several searches and a single Back.
  await page.waitForFunction(() => history.state !== null);
  const before = await page.evaluate(() => history.length);
  await search(page, WORD);
  await expect(page).toHaveURL(new RegExp(`${url(ids.b, "/search")}\\?q=${WORD}$`), { timeout: 20_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Search" })).toBeVisible();
  const results = page.getByRole("region", { name: `Results in ${other.name}` });
  await expect(results.getByRole("link", { name: /Screens fixture page/ })).toBeVisible({ timeout: 30_000 });
  // Member results sit one level under the screen's h1.
  await expect(results.getByRole("heading", { level: 2, name: other.name })).toBeVisible();
  await expect(page.getByRole("status")).toContainText(`for “${WORD}” in 1 of 1 member`);
  expect(await blockingViolations(page)).toEqual([]);

  expect(await page.evaluate(() => history.length), "one search adds one entry").toBe(before + 1);
  await page.reload();
  await expect(results.getByRole("link", { name: /Screens fixture page/ })).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => history.length), "reload keeps that entry").toBe(before + 1);
  const back = Date.now();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${url(ids.b)}$`));
  await expect(page.getByRole("heading", { level: 1, name: NAMES.b })).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });
  console.log(`Workspace search Back to Overview in ${Date.now() - back}ms`);
});

test("Back restores the Overview even before the reloaded Search screen hydrates", async ({ page }) => {
  await page.goto(url(ids.b));
  // Start with the app router active, as it is for a reader already using the Workspace.
  await page.waitForFunction(() => history.state !== null);
  await search(page, WORD);
  const results = page.getByRole("region", { name: `Results in ${other.name}` });
  await expect(results).toBeVisible({ timeout: 30_000 });

  // Return from the server-rendered results while the router has no popstate listener.
  const scripts = /\/_next\/static\/.*\.js(?:\?|$)/;
  await page.route(scripts, (route) => route.abort());
  await page.reload();
  await expect(results).toBeVisible();
  await page.unroute(scripts);
  await page.goBack();
  await expect(page).toHaveURL(url(ids.b));
  await expect(page.getByRole("heading", { level: 1, name: NAMES.b })).toBeVisible();
});

test("a search started in one Workspace never shows its answer in another's screen", async ({ page }) => {
  await page.goto(url(ids.b, "/search"));
  await expect(page.getByRole("heading", { level: 1, name: "Search" })).toBeVisible();
  // The query is sent in Workspace beta, and the reader leaves for alpha before its answer is drawn.
  await search(page, WORD);
  await page.goto(url(ids.a, `/search?q=${WORD}`));

  await expect(page.getByText(`${NAMES.a} · this machine only`)).toBeVisible();
  // The answer drawn is alpha's own: its one member, which does not hold the word.
  await expect(page.getByText(`No matches in ${current.name}.`, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("region", { name: `Results in ${other.name}` })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Screens fixture page/ })).toHaveCount(0);
});

test("shows pending Workspace navigation while a diagram response is held", async ({ page }) => {
  await page.goto(url(ids.b, "/settings"));
  await page.waitForFunction(() => history.state !== null);
  const nav = page.getByRole("navigation", { name: "Workspace sections" });
  for (const [label, section] of [["Feature Map", "/map"], ["Overview", ""]]) {
    const path = url(ids.b, section);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(request => request.pathname === path, async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    const link = nav.getByRole("link", { name: label, exact: true });
    try {
      await link.click();
      await expect(nav.getByRole("status")).toHaveText(`Opening ${label}…`);
    } finally {
      release();
    }
    await expect(page).toHaveURL(path);
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(nav.getByRole("status")).toHaveCount(0);
  }
});

test("every screen of a Workspace is reached by keyboard from its navigation", async ({ page }) => {
  // Two Overview renders, each reading every member (MEMBER_READ_TIMEOUT), and three more screens.
  test.slow();
  await page.goto(url(ids.a), { timeout: MEMBER_READ_TIMEOUT });
  await expect(page.getByRole("heading", { level: 1, name: NAMES.a })).toBeVisible({ timeout: MEMBER_READ_TIMEOUT });
  const nav = page.getByRole("navigation", { name: "Workspace sections" });
  for (const [label, path, heading] of [
    ["Search", "/search", "Search"],
    ["Projects", "/projects", "Projects"],
    ["Settings", "/settings", "Settings"],
    ["Overview", "", NAMES.a],
  ] as const) {
    const link = nav.getByRole("link", { name: label, exact: true });
    await link.focus();
    await expect(link).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${url(ids.a, path)}$`), { timeout: MEMBER_READ_TIMEOUT });
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await expect(nav.getByRole("link", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
  }
});

/** A theme switch fades colours over a moment; a shot taken mid-fade shows neither theme. */
async function transitionsDone(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))));
}

/**
 * Screens scanned in the dark theme too. The others still hold a filled
 * primary button, which fails dark contrast until the palette is fixed (COD-232).
 */
const DARK_SCANNED = new Set(["overview", "search"]);

const SCREENS = [
  { name: "overview", path: () => url(ids.a), heading: () => NAMES.a, region: "Workspace" },
  { name: "search", path: () => url(ids.b, `/search?q=${WORD}`), heading: () => "Search", region: "Workspace search" },
  { name: "projects", path: () => url(ids.a, "/projects"), heading: () => "Projects", region: "Workspace projects" },
  { name: "settings", path: () => url(ids.a, "/settings"), heading: () => "Settings", region: "Workspace settings" },
];

for (const screen of SCREENS) {
  test(`the Workspace ${screen.name} screen works on a phone and in both themes, with no serious accessibility violations`, async ({
    page,
  }) => {
    await page.goto(screen.path());
    await expect(page.getByRole("heading", { level: 1, name: screen.heading() })).toBeVisible();
    if (screen.name === "search") {
      await expect(page.getByRole("region", { name: `Results in ${other.name}` })).toBeVisible({ timeout: 30_000 });
    }
    // Checkout and save-location paths are this machine's: masked in every shot.
    const mask = [page.locator("main .font-mono").filter({ hasText: /[/\\]/ })];
    for (const [width, height, kind] of [
      [1280, 900, "desktop"],
      [390, 844, "mobile"],
    ] as const) {
      await page.setViewportSize({ width, height });
      const content = page.getByRole("region", { name: screen.region, exact: true });
      await expect(content.getByRole("heading", { level: 1 })).toBeVisible();
      expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth), `${screen.name} at ${width}px`).toBeLessThanOrEqual(1);
      await expect(page.getByRole("navigation", { name: "Workspace sections" }).getByRole("link", { name: "Settings" })).toBeVisible();
      await buttonsSettled(page);
      await transitionsDone(page);
      expect(await blockingViolations(page)).toEqual([]);
      if (process.env.CODEWIKI_SHOTS) {
        await transitionsDone(page);
        await page.screenshot({ path: `screenshots/${kind}-17-workspace-${screen.name}-light.png`, mask });
      }
      if (DARK_SCANNED.has(screen.name) || process.env.CODEWIKI_SHOTS) {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(page.locator("html")).toHaveClass(/dark/);
        await transitionsDone(page);
        if (DARK_SCANNED.has(screen.name)) expect(await blockingViolations(page), `${screen.name} dark`).toEqual([]);
        if (process.env.CODEWIKI_SHOTS) {
          await page.screenshot({ path: `screenshots/${kind}-17-workspace-${screen.name}-dark.png`, mask });
        }
        await page.emulateMedia({ colorScheme: "light" });
        await transitionsDone(page);
      }
    }
  });
}

test("a query of one long unbroken token fits the Search screen on a phone", async ({ page }) => {
  const token = "x".repeat(200);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url(ids.b, `/search?q=${token}`));
  const content = page.getByRole("region", { name: "Workspace search", exact: true });
  await expect(content.getByRole("status")).toContainText(token, { timeout: 30_000 });
  expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(content.getByText(`No matches in ${other.name}.`, { exact: true })).toBeVisible();
});

test("a member whose Project id opens a checkout with a long name says so without widening Projects on a phone", async ({
  page,
}) => {
  // Two checkouts of one project: the member, and a copy with one long unbroken directory name that serves the id.
  const twinId = `01M7E2E${"0".repeat(18)}K`;
  const make = async (dir: string) => {
    await mkdir(join(dir, ".codewiki"), { recursive: true });
    await writeFile(join(dir, ".codewiki", "policy.json"), JSON.stringify({ project: { id: twinId } }), "utf8");
    expect((await write("post", "/api/projects", { path: dir })).ok()).toBe(true);
  };
  const member = join(scratch, "bound-member");
  // As long as Windows' path limit leaves room for: the point is one word with nowhere to break.
  const served = join(scratch, "L".repeat(Math.max(40, 200 - scratch.length)));
  await make(member);
  await make(served);
  let workspace = "";
  try {
    const bound = await write("post", "/api/projects/binding", { projectId: twinId, path: served });
    expect(bound.ok(), await bound.text()).toBe(true);
    const created = await write("post", "/api/workspaces", { name: "E2E bound elsewhere", members: [member], location: join(scratch, "bound") });
    expect(created.ok()).toBe(true);
    workspace = ((await created.json()) as { id: string }).id;

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url(workspace, "/projects"));
    const content = page.getByRole("region", { name: "Workspace projects", exact: true });
    const note = content.locator("[data-wiki-note]");
    await expect(note).toContainText(served);
    // Its wiki link is withheld: the id opens the other checkout.
    await expect(content.getByRole("link", { name: /own wiki$/ })).toHaveCount(0);
    expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    if (workspace) await write("delete", "/api/workspaces", { id: workspace });
    for (const dir of [member, served]) await write("delete", "/api/projects", { path: dir });
  }
});
