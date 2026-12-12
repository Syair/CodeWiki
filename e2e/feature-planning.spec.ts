import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { newPageId } from "../src/lib/wiki/page/id";
import { featureWikiUrl } from "../src/lib/wiki/placement/reader-url";
import { testFeature, testMap } from "../src/test/feature-map";
import { writePage } from "../src/test/page-file";
import { stateChartPage } from "../src/test/state-chart-page";

test("a pending Feature survives bootstrap setup, review, discard and confirmed reuse without an Agent", async ({
  page, request, baseURL,
}) => {
  test.setTimeout(180_000);
  const path = await mkdtemp(join(tmpdir(), "cw-feature-plan-"));
  const wikiDir = join(path, ".codewiki");
  const projectId = newPageId();
  const feature = testFeature("Submit purchase", {
    files: ["purchase.ts"], pages: [{ state: "pending", description: "Follow the payment." }],
  });
  const headers = { Origin: baseURL!, Connection: "close" };
  const original = (await (await request.get("/api/projects")).json()).currentPath;
  let registered = false;
  try {
    await mkdir(wikiDir);
    const file = join(wikiDir, "feature-map.json");
    const initial = JSON.stringify(testMap([feature]));
    await writeFile(file, initial);
    await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ project: { id: projectId } }));
    await writeFile(join(path, "purchase.ts"), "export const submit = () => true;\n");
    registered = (await request.post("/api/projects", { headers, data: { path } })).ok();
    expect(registered).toBe(true);
    const writes: string[] = [];
    page.on("request", req => {
      const url = new URL(req.url()).pathname;
      if (req.method() === "POST" && url.startsWith("/api/outline/")) writes.push(url);
    });
    await page.route("**/api/agents*", route => route.fulfill({ json: { agents: [] } }));
    const url = `/p/${projectId}${featureWikiUrl(feature)}`;
    await page.goto(url);
    const detail = page.getByRole("region", { name: "What explains it" });
    await detail.getByRole("link", { name: "Plan Pages or link an existing Page" }).click();
    const setup = page.getByRole("region", { name: "Planning setup" });
    await expect(setup.getByRole("button", { name: "Build initial wiki" })).toBeDisabled();
    const planning = page.url();
    expect(planning).toContain(feature.featureId);
    await setup.getByRole("link", { name: "Open Model setup" }).click();
    await expect(page.getByRole("heading", { name: "Model setup" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(planning);
    expect(writes).toEqual([]);

    // A Page is now available, just as after a separate initial run.
    const id = newPageId();
    const source = stateChartPage("Checkout details.").replace("Sign-in", "Payment flow")
      .replace("---\n", `---\nid: ${id}\n`);
    await writePage("payment", source, { wikiDir });
    await writePage("category", [
      "---", `id: ${newPageId()}`, `title: ${feature.name}`, "type: overview", "role: category",
      "generated_at_sha: abc1234", "references: []", "---", "", "Choose a topic.", "",
    ].join("\n"), { wikiDir });
    await page.reload();
    const plan = page.getByRole("region", { name: "Plan this Feature" });
    await expect(plan).toContainText(feature.userGoal);
    await plan.getByText(/Map evidence/).click();
    await expect(plan.getByText("purchase.ts", { exact: true })).toBeVisible();
    await expect(plan.getByRole("status")).toContainText("A Category already has this title");
    await expect(plan.getByRole("button", { name: "Review proposed Page" })).toBeDisabled();
    await plan.getByRole("textbox", { name: "New Page title" }).fill("Submit from the cart");
    await plan.getByRole("button", { name: "Review proposed Page" }).click();
    await expect(page.getByRole("button", { name: "Approve 1 page" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Re-propose" })).toHaveCount(0);
    expect(await readFile(file, "utf8")).toBe(initial);
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "Discard" }).click();
    await plan.getByRole("combobox", { name: "Existing Page" }).selectOption(id);
    expect(writes).toEqual(["/api/outline/feature", "/api/outline/cancel"]);
    await plan.getByRole("button", { name: "Link this Page" }).click();
    await expect(page).toHaveURL(new URL(url, baseURL).href);
    await expect(detail.getByRole("link", { name: "Payment flow" })).toBeVisible();
    expect(writes).toEqual(["/api/outline/feature", "/api/outline/cancel", "/api/outline/feature"]);
    expect(JSON.parse(await readFile(file, "utf8")).features[0].pages).toEqual([{ state: "linked", pageId: id }]);
  } finally {
    if (registered) {
      if (original) await request.post("/api/projects/current", { headers, data: { path: original } });
      await request.delete("/api/projects", { headers, data: { path } });
    }
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }
});
