import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openPalette } from "./helpers";

/**
 * Journey 6 — two projects in two tabs. A canonical URL names its project,
 * and a tab keeps to the project its URL names whatever the app's default
 * project becomes: what it shows, what it links to and what its API requests
 * read.
 *
 * The suite's server has one project, the repository itself. This spec
 * registers two throwaway ones beside it (one whose wiki has a Project id,
 * one whose wiki has none), and removes them and restores the default
 * project when it is done, whether or not it passed.
 */

type Registry = {
  projects: { path: string; projectId: string | null }[];
  currentPath: string | null;
};

/** A well-formed Project id no other wiki holds. A fixture's, never minted by the app. */
const SECOND_ID = `01M7E2E${"0".repeat(18)}B`;
/** A well-formed Project id that no registered wiki holds. */
const UNKNOWN_ID = `01M7E2E${"0".repeat(18)}Z`;
const SECOND_PAGE = "Second project only page";
const BARE_PAGE = "Bare project only page";

let origin: string;
let api: APIRequestContext;
let original: Registry;
let second: string;
let bare: string;

/** A project directory holding a wiki of one Page, and a Project id when given one. */
async function projectFixture(title: string, projectId: string | null): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-e2e-project-")));
  const wiki = join(dir, ".codewiki");
  await mkdir(wiki, { recursive: true });
  await writeFile(
    join(wiki, "only-page.mdx"),
    `---\ntitle: ${title}\ntype: overview\ngenerated_at_sha: abc123\n---\n\nA Page of a fixture project.\n`,
    "utf8",
  );
  if (projectId) {
    await writeFile(join(wiki, "policy.json"), JSON.stringify({ project: { id: projectId } }), "utf8");
  }
  return dir;
}

const registry = async (): Promise<Registry> => (await api.get("/api/projects")).json();

/** The proxy refuses a write with no Origin, as a browser never sends one. */
const write = (method: "post" | "delete", url: string, data: object) =>
  api[method](url, { data, headers: { Origin: origin } });

const setDefault = async (path: string) =>
  expect((await write("post", "/api/projects/current", { path })).ok()).toBe(true);

/** The titles of the Pages the tab's own search index holds: what its API requests read. */
async function searchablePages(page: Page): Promise<string[]> {
  const palette = await openPalette(page);
  const rows = palette.locator("button[data-row-kind='page']");
  await expect(rows.first()).toBeVisible();
  const titles = await rows.allInnerTexts();
  await page.keyboard.press("Escape");
  return titles;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  // Browser navigation can outlive a dev server's idle connection. Keep the
  // fixture's next write off a stale socket without retrying any mutation.
  api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Connection: "close" } });
  original = await registry();
  second = await projectFixture(SECOND_PAGE, SECOND_ID);
  bare = await projectFixture(BARE_PAGE, null);
  for (const path of [second, bare]) {
    expect((await write("post", "/api/projects", { path })).ok()).toBe(true);
  }
});

test.afterAll(async () => {
  if (original.currentPath) await write("post", "/api/projects/current", { path: original.currentPath });
  for (const path of [second, bare]) {
    await write("delete", "/api/projects", { path });
    await rm(path, { recursive: true, force: true });
  }
  await api.dispose();
});

test("each tab stays on the project its URL names when the default project changes", async ({
  context,
}) => {
  const firstId = original.projects.find((p) => p.path === original.currentPath)?.projectId;
  test.skip(!firstId, "the wiki under test has no Project id, so it has no canonical URL");

  const tabA = await context.newPage();
  const tabB = await context.newPage();
  await tabA.goto(`/p/${firstId}/wiki/features`);
  await tabB.goto(`/p/${SECOND_ID}/wiki/features`);

  const sidebarB = tabB.locator("#wiki-navigation");
  await expect(sidebarB.getByRole("link", { name: SECOND_PAGE })).toBeVisible();
  await expect(tabA.locator("#wiki-navigation").getByRole("link", { name: SECOND_PAGE })).toHaveCount(0);

  // The default project moves to the second project, as a switch in any tab moves it.
  await setDefault(second);
  await tabA.reload();
  await tabB.reload();

  // Tab A still shows the first project: its URL, its Pages and its links.
  await expect(tabA).toHaveURL(new RegExp(`/p/${firstId}/wiki/features$`));
  const sidebarA = tabA.locator("#wiki-navigation");
  await expect(sidebarA.getByRole("link", { name: SECOND_PAGE })).toHaveCount(0);
  await expect(sidebarA.getByRole("link", { name: "Plan pages" })).toHaveAttribute(
    "href",
    `/p/${firstId}/wiki/plan`,
  );
  // And so do the requests its page sends: the search index is the first project's.
  expect(await searchablePages(tabA)).not.toContain(SECOND_PAGE);

  // Tab B shows the second project, before and after.
  await expect(sidebarB.getByRole("link", { name: SECOND_PAGE })).toBeVisible();
  expect((await searchablePages(tabB)).some((title) => title.includes(SECOND_PAGE))).toBe(true);

  // A link followed inside tab A stays in the first project.
  await tabA.getByRole("navigation", { name: "Wiki views" }).getByRole("link", { name: "Coverage" }).click();
  await expect(tabA).toHaveURL(new RegExp(`/p/${firstId}/wiki/coverage$`));
});

test("the Workspace list opens from the project switcher, outside the tab's project", async ({ page }) => {
  await page.goto(`/p/${SECOND_ID}/wiki/features`);
  // A Workspace groups projects, so one project's wiki sidebar does not offer it (COD-272).
  await expect(page.locator("#wiki-navigation").getByRole("link", { name: /workspace/i })).toHaveCount(0);

  await page.getByRole("button", { name: /switch project/i }).click();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();

  // A Workspace is no project's, so its URL carries no project (COD-301).
  await expect(page).toHaveURL(/\/workspaces$/);
  await expect(page.getByRole("heading", { level: 1, name: "Workspaces" })).toBeVisible();
  await expect(page.locator("#wiki-navigation")).toHaveCount(0);
  // The panel closed behind the navigation.
  await expect(page.getByRole("link", { name: "Workspace", exact: true })).toHaveCount(0);
});

test("a URL with no project opens the default project at its canonical URL", async ({ page }) => {
  await setDefault(second);

  await page.goto("/");
  await expect(page).toHaveURL(new RegExp(`/p/${SECOND_ID}/wiki/features$`));
  // The second project has no Feature map, which is a state of its own and not an error.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/has no Feature map yet/);
  // The empty state offers to generate one.
  await expect(page.getByRole("button", { name: "Generate the Feature map" })).toBeVisible();
  // Reading goes on: its Page is one click away.
  await page.locator("#wiki-navigation").getByRole("link", { name: SECOND_PAGE }).click();
  await expect(page.getByRole("heading", { level: 1, name: SECOND_PAGE })).toBeVisible({
    timeout: 45_000,
  });
});

test("a project whose wiki has no Project id is served under /wiki", async ({ page }) => {
  await setDefault(bare);

  await page.goto("/");
  await expect(page).toHaveURL(/\/wiki\/features$/);
  expect(new URL(page.url()).pathname).toBe("/wiki/features");
  const sidebar = page.locator("#wiki-navigation");
  await expect(sidebar.getByRole("link", { name: BARE_PAGE })).toBeVisible();
  // Its links name no project either.
  await expect(sidebar.getByRole("link", { name: "Plan pages" })).toHaveAttribute("href", "/wiki/plan");
});

test("a Project id no registered wiki holds says so, and opens no other project", async ({ page }) => {
  await page.goto(`/p/${UNKNOWN_ID}/wiki/features`);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "This project is not registered on this machine",
  );
  await expect(page.getByText(UNKNOWN_ID)).toBeVisible();
  // No sidebar of any project is drawn around the message.
  await expect(page.locator("#wiki-navigation")).toHaveCount(0);
});

test("a project segment that is no Project id is not found", async ({ page }) => {
  const response = await page.goto("/p/not-a-project-id/wiki/features");
  expect(response?.status()).toBe(404);
});
