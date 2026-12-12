import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { newPageId } from "../src/lib/wiki/page/id";
import { openWithScriptsHeld } from "./helpers";

test("changing a shared Project id requires confirmation and leaves the default project and wiki files alone", async ({
  page, request, baseURL,
}) => {
  const projectId = newPageId();
  const root = await mkdtemp(join(tmpdir(), "cw-bind-"));
  const first = join(root, "alpha");
  const second = join(root, "beta");
  const policy = JSON.stringify({ project: { id: projectId } });
  const headers = { Origin: baseURL!, Connection: "close" };
  const registry = async () => (await request.get("/api/projects", { headers })).json();
  const registered: string[] = [];
  try {
    for (const [path, name] of [[first, "App Alpha"], [second, "App Beta"]]) {
      await mkdir(join(path, ".codewiki"), { recursive: true });
      await writeFile(join(path, ".codewiki", "policy.json"), policy);
      const added = await request.post("/api/projects", { headers, data: { path, name } });
      expect(added.ok(), await added.text()).toBe(true);
      registered.push(path);
    }
    const previous = (await registry()).currentPath;
    const choose = page.getByRole("listitem").filter({ hasText: first }).getByRole("button", { name: "Use this checkout" });
    const bindings: string[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/projects/binding") {
        bindings.push(req.postDataJSON().path);
      }
    });
    const switcher = page.getByRole("button", { name: /^Switch project\./ });
    await openWithScriptsHeld(page, `/p/${projectId}/wiki/features`, choose, switcher);
    await expect(page.getByRole("heading", { name: "Several checkouts hold this project" })).toBeVisible();
    expect(bindings).toEqual([]);
    await choose.click();
    await expect(page.getByRole("heading", { name: "Several checkouts hold this project" })).toHaveCount(0);
    await page.getByRole("button", { name: /Current project: App Alpha/ }).click();
    const conflict = page.getByRole("listitem").filter({ hasText: "App Beta" }).filter({ has: page.locator("[data-id-opens-elsewhere]") });
    await expect(conflict.locator("[data-id-opens-elsewhere]")).toContainText(first);
    expect(bindings).toEqual([first]);
    await expect(conflict.getByRole("button", { name: /^App Beta/ })).toBeDisabled();
    const staleChoice = await request.post("/api/projects/current", {
      headers, data: { path: second, requireOwnCheckout: true },
    });
    expect(staleChoice.status()).toBe(409);
    expect((await registry()).currentPath).toBe(previous);
    const change = page.getByRole("button", { name: "Change checkout for links" });
    await change.click();
    const dialog = page.getByRole("dialog", { name: "Change checkout for project links" });
    await expect(dialog).toContainText(first);
    const use = dialog.getByRole("button", { name: "Use this checkout" });
    await expect(use).toBeDisabled();
    await dialog.getByRole("radio", { name: /App Beta/ }).check();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(change).toBeFocused();
    await change.click();
    await dialog.getByRole("radio", { name: /App Beta/ }).check();
    await use.click();
    await expect(page.getByRole("button", { name: /Current project: App Beta/ })).toBeVisible();
    expect(bindings).toEqual([first, second]);
    await expect(page).toHaveURL(`/p/${projectId}/wiki/features`);

    const stale = await request.post("/api/projects/binding", {
      headers, data: { projectId, path: first, expectedPath: first },
    });
    expect(stale.status()).toBe(409);
    const now = await registry();
    expect(now.currentPath).toBe(previous);
    expect(now.projects).toContainEqual(expect.objectContaining({
      path: first, projectIdOpens: { kind: "elsewhere", path: second },
    }));
    for (const path of registered) {
      expect(await readFile(join(path, ".codewiki", "policy.json"), "utf8")).toBe(policy);
    }
  } finally {
    for (const path of registered) await request.delete("/api/projects", { headers, data: { path } });
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
