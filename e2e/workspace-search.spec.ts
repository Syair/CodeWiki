import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { newPageId } from "../src/lib/wiki/page/id";
import { testFeature, testMap } from "../src/test/feature-map";
import { stateChartPage } from "../src/test/state-chart-page";

test("Workspace search preserves the query, object type, member and checkout across every open", async ({
  page, request, baseURL,
}) => {
  test.setTimeout(180_000);
  const scratch = await mkdtemp(join(tmpdir(), "cw-search-"));
  const north = join(scratch, "north"), south = join(scratch, "south"), auth = join(scratch, "auth");
  const shared = newPageId();
  const feature = testFeature("Submit purchase");
  const headers = { Origin: baseURL!, Connection: "close" };
  const write = (method: "post" | "delete" | "patch", url: string, data: object) =>
    request[method](url, { headers, data });
  let workspace = "";
  const registered: string[] = [];
  const bind = (path: string) => write("post", "/api/projects/binding", { projectId: shared, path });
  try {
    for (const path of [north, south, auth]) {
      const wiki = join(path, ".codewiki");
      await mkdir(wiki, { recursive: true });
      const id = path === auth ? newPageId() : shared;
      await writeFile(join(wiki, "policy.json"), JSON.stringify({ project: { id } }));
      if (path === auth) {
        const pageId = newPageId();
        await writeFile(join(wiki, "signin.mdx"), stateChartPage().replace("---\n", `---\nid: ${pageId}\n`));
      } else {
        const sameId = path === north ? feature : { ...feature, userGoal: "South account only" };
        await writeFile(join(wiki, "feature-map.json"), JSON.stringify(testMap([sameId])));
      }
      const added = await write("post", "/api/projects", { path, name: path === auth ? "Accounts" : "Store" });
      expect(added.ok()).toBe(true);
      registered.push(path);
    }
    expect((await bind(north)).ok()).toBe(true);
    const created = await write("post", "/api/workspaces", {
      name: "Search fixture", members: [north, auth], location: join(scratch, "ws"),
    });
    expect(created.ok()).toBe(true);
    workspace = (await created.json()).id;
    const search = `/w/${workspace}/search`;
    await page.goto(search + "?q=Submit+purchase");
    const found = page.getByRole("link", { name: /Feature · Submit purchase/ });
    await expect(found).toBeVisible();
    const hit = (await found.getAttribute("href"))!;
    expect(hit).not.toContain(encodeURIComponent(north));
    await found.click();
    await expect(page.getByRole("article", { name: feature.name })).toContainText(feature.userGoal);
    const landing = page.url();
    const back = page.getByRole("link", { name: "Back to search results" });
    await back.click();
    await expect(page.getByRole("searchbox")).toHaveValue("Submit purchase");
    await expect(found).toBeVisible();

    await page.goto(search + "?q=error+appears");
    await page.getByRole("link", { name: /State chart · Sign in to the app/ }).click();
    await expect(back).toBeVisible();
    expect(new URL(page.url()).searchParams.get("transition")).toBe("reject");
    await back.click();
    await expect(page.getByRole("searchbox")).toHaveValue("error appears");
    await page.goto(search + "?q=Sign-in");
    await page.getByRole("list", { name: "Pages in Accounts" }).getByRole("link").first().click();
    await expect(back).toBeVisible();
    await back.click();
    await expect(page.getByRole("searchbox")).toHaveValue("Sign-in");

    const blocked = page.getByRole("heading", { name: "This search result could not be opened" });
    expect((await bind(south)).ok()).toBe(true);
    await page.goto(hit);
    await expect(blocked).toBeVisible();
    await page.getByRole("link", { name: "Search again" }).click();
    await expect(page.getByRole("searchbox")).toHaveValue("Submit purchase");
    await expect(page.locator("[data-unopenable]")).toContainText("another checkout");
    // An open whose redirect was already issued is still checked on arrival.
    await page.goto(landing);
    await expect(blocked).toBeVisible();
    await expect(page.locator("body")).not.toContainText("South account only");
    expect((await bind(north)).ok()).toBe(true);
    expect((await write("patch", "/api/workspaces", { id: workspace, members: [auth] })).ok()).toBe(true);
    await page.goto(hit);
    await expect(blocked).toBeVisible();
    await page.goto(landing);
    await expect(blocked).toBeVisible();
  } finally {
    if (workspace) await write("delete", "/api/workspaces", { id: workspace });
    for (const path of registered) await write("delete", "/api/projects", { path });
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
});
