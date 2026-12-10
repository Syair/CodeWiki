import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";

/**
 * Journey: Project Ask on the legacy tree reads its Workspace choices per
 * request (COD-305 review). A current project with no Project id is served at
 * `/wiki/ask` itself. A production build once rendered that route at build
 * time, so a Workspace made later was never offered; this spec makes the
 * project current, adds it to a Workspace after the server started, and
 * expects the choice. Run it against `next start` as well as the dev server.
 *
 * It changes the app's current project, and puts the one it found back.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let path: string;
let previous: string | null;
let workspaceId: string | null = null;

const NAME = "E2E legacy ask";
const write = (method: "post" | "delete", url: string, data: object) => api[method](url, { data, headers: { Origin: origin } });

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "cw-ask-legacy-"));
  path = join(scratch, "ask-legacy");
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), `{ "name": "ask-legacy" }\n`);
  previous = ((await (await api.get("/api/projects")).json()) as { currentPath: string | null }).currentPath;
  expect((await write("post", "/api/projects", { path, name: "ask-legacy" })).ok()).toBe(true);
});

test.afterAll(async () => {
  if (previous) await write("post", "/api/projects/current", { path: previous });
  if (workspaceId) await write("delete", "/api/workspaces", { id: workspaceId });
  await write("delete", "/api/projects", { path });
  await api.dispose();
  // Windows can still hold a handle in the just-removed checkout for a moment (EBUSY): retry, bounded.
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("the legacy /wiki/ask offers a Workspace made after the server started, for a current project without a Project id", async ({ page }) => {
  expect((await write("post", "/api/projects/current", { path })).ok()).toBe(true);
  await page.goto("/wiki/ask");
  // No Project id: served on the legacy tree, not redirected.
  await expect(page).toHaveURL(/\/wiki\/ask$/);
  await expect(page.getByRole("heading", { level: 1, name: "Ask" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Ask across a Workspace" })).toHaveCount(0);

  const created = await write("post", "/api/workspaces", { name: NAME, members: [path], location: join(scratch, "ws") });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  await page.reload();
  const choice = page.getByRole("navigation", { name: "Ask across a Workspace" });
  await expect(choice.getByRole("link", { name: `Ask across ${NAME}`, exact: true })).toHaveAttribute(
    "href",
    `/w/${encodeURIComponent(workspaceId)}/ask`,
  );
});
