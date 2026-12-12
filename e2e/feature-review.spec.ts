import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base } from "@playwright/test";
import { contentHash } from "../src/lib/code/hash";
import { newFeatureDomainId } from "../src/lib/wiki/feature-map/id";
import type { Feature } from "../src/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "../src/lib/wiki/feature-map/serialize";
import { newPageId } from "../src/lib/wiki/page/id";
import { featureWikiUrl, overviewFeatureWikiUrl } from "../src/lib/wiki/placement/reader-url";
import { testFeature, testMap } from "../src/test/feature-map";
import { createHermeticGit } from "../src/test/hermetic-git";

type Shop = { a: Feature; b: Feature; prefix: string; file: string };

const test = base.extend<{ shop: Shop }>({
  shop: async ({ request, baseURL, context }, runTest) => {
    const path = await mkdtemp(join(tmpdir(), "cw-review-"));
    const { gitOk, dispose } = await createHermeticGit();
    const headers = { Origin: baseURL!, Connection: "close" };
    const original = (await (await request.get("/api/projects")).json()).currentPath;
    let registered = false;
    try {
      const projectId = newPageId();
      const domainId = newFeatureDomainId();
      const a = testFeature("Review cart", { domainId, files: ["cart.ts"] });
      const b = testFeature("Pay for cart", { domainId, files: ["pay.ts"] });
      a.handsOverTo = [{ featureId: b.featureId }];
      const wiki = join(path, ".codewiki");
      await mkdir(wiki);
      await writeFile(join(wiki, "policy.json"), JSON.stringify({ project: { id: projectId } }));
      const source = "export const price = 10;\n";
      await gitOk(path, "init", "-q", "-b", "main");
      for (const name of ["cart.ts", "pay.ts"]) await writeFile(join(path, name), source);
      await gitOk(path, "add", "cart.ts", "pay.ts");
      await gitOk(path, "commit", "-qm", "Initial prices");
      const commit = (await gitOk(path, "rev-parse", "HEAD")).trim().slice(0, 12);
      for (const entry of [...a.evidence, ...b.evidence]) {
        entry.capture = {
          state: "captured", snapshot: { commit, clean: true }, contentHash: contentHash(source),
          capturedAt: "2026-01-01T00:00:00.000Z",
        };
        await writeFile(join(path, entry.reference.path), source.replace("10", "20"));
      }
      await gitOk(path, "commit", "-qam", "New prices");
      const file = join(wiki, "feature-map.json");
      const map = testMap([a, b], [{ domainId, name: "Shopping", parentDomainId: null }]);
      map.unknowns = ["How long is delivery?", "Estimated delivery time?", "Do we support refunds?"];
      await writeFile(file, serializeFeatureMap(map));
      registered = (await request.post("/api/projects", { headers, data: { path } })).ok();
      expect(registered).toBe(true);
      await context.route("**/api/agents*", route => route.fulfill({ json: { agents: [] } }));
      await runTest({ a, b, file, prefix: `/p/${projectId}` });
    } finally {
      // Stop both tabs polling before removing their checkout. On Windows
      // a Git child finishing a read can still hold the directory open.
      try {
        await Promise.all(context.pages().map(page => page.close()));
        if (registered) {
          if (original) await request.post("/api/projects/current", { headers, data: { path: original } });
          await request.delete("/api/projects", { headers, data: { path } });
        }
      } finally {
        await Promise.all([dispose(), rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })]);
      }
    }
  },
});

const updateUrl = /\/api\/feature-map\/update(?:\/decision)?(?:\?.*)?$/;
function run(feature: Feature, complete = true) {
  return {
    id: `run-${feature.featureId}`, featureId: feature.featureId, name: feature.name,
    phase: complete ? "complete" : "running", step: complete ? "review" : "proposing",
    agent: { id: "codex", model: null, effort: null }, baseRevision: "sha256:reviewed",
    usage: { calls: 1, promptTokens: 100, outputTokens: 20 },
    stale: [{ reference: feature.evidence[0]!.reference.path, reason: "Price changed." }],
    proposal: complete ? { outcome: "still-true", reason: `Reviewed only ${feature.name}.`, draft: {}, change: null } : null,
  };
}

test("switching stale Features detaches the old approval in both flows", async ({ page, shop }) => {
  const { a, b, prefix } = shop;
  const decisions: string[] = [];
  await page.route(updateUrl, route => {
    if (route.request().method() === "POST") decisions.push(route.request().postDataJSON().runId);
    return route.fulfill({ json: { run: run(a) } });
  });
  for (const url of [featureWikiUrl, overviewFeatureWikiUrl]) {
    await page.goto(prefix + url(a));
    await expect(page.getByRole("button", { name: "Approve and capture again" })).toBeVisible();
    await page.locator(`a[data-feature-id="${b.featureId}"]:visible`).first().click();
    await expect(page.locator("[data-selected-feature] h3")).toHaveText(b.name);
    await expect(page.getByRole("button", { name: "Update this Feature" })).toBeVisible();
    await expect(page.locator("[data-feature-update-review]")).toHaveCount(0);
  }
  expect(decisions).toEqual([]);
});

test("a second tab can review its own proposal without giving it to a polling tab", async ({ page, context, shop }) => {
  const { a, b, prefix } = shop;
  const second = await context.newPage();
  const decisions: string[] = [];
  const polls: string[] = [];
  let replaced = false;
  await context.route(updateUrl, route => {
    const request = route.request();
    const inSecond = request.frame().page() === second;
    if (request.method() === "POST") {
      decisions.push(request.postDataJSON().runId);
      return route.fulfill({ json: { revision: "sha256:updated" } });
    }
    if (inSecond) replaced = true;
    const expected = new URL(request.url()).searchParams.get("runId");
    if (!inSecond && replaced) polls.push(expected ?? "");
    // Exercise the browser's own guard even if a server returns a successor.
    return route.fulfill({ json: { run: replaced ? run(b) : run(a, false) } });
  });
  await page.goto(prefix + featureWikiUrl(a));
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  await expect(cancel).toBeVisible();
  await second.goto(prefix + featureWikiUrl(b));
  const approve = { name: "Approve and capture again" };
  await expect(second.getByRole("button", approve)).toBeVisible();
  await expect.poll(() => polls.length).toBeGreaterThan(0);
  await expect(cancel).toHaveCount(0);
  expect(polls.every(id => id === run(a).id)).toBe(true);
  await expect(page.getByRole("button", approve)).toHaveCount(0);
  await second.getByRole("button", approve).click();
  await expect.poll(() => decisions).toEqual([run(b).id]);
});

test("a reviewer merges and resolves existing questions without regenerating or recapturing the map", async ({ page, context, shop }) => {
  const url = shop.prefix + "/wiki/features";
  const stale = await context.newPage();
  await Promise.all([page.goto(url), stale.goto(url)]);
  const before = JSON.parse(await readFile(shop.file, "utf8"));
  for (const tab of [page, stale]) {
    await tab.getByText("Review open questions (3)").click();
    await tab.getByRole("combobox", { name: "Do we support refunds?" }).selectOption("resolve");
    await tab.getByRole("textbox", { name: "Reason for Do we support refunds?" }).fill("Confirmed by the refund policy.");
  }
  await page.getByRole("combobox", { name: "Estimated delivery time?" }).selectOption("merge");
  const save = page.getByRole("button", { name: "Save question decisions" });
  await expect(save).toBeDisabled();
  await page.getByRole("combobox", { name: /Keep open instead/ }).selectOption("How long is delivery?");
  await page.getByRole("textbox", { name: "Reason for Estimated delivery time?" }).fill("Same delivery window.");
  await save.click();
  await page.getByText("Question history (2)").click();
  await expect(page.getByText("Same delivery window.")).toBeVisible();
  const saved = JSON.parse(await readFile(shop.file, "utf8"));
  expect(saved.unknowns).toEqual(["How long is delivery?"]);
  expect(saved.unknownReviews).toHaveLength(2);
  expect(saved.features).toEqual(before.features);
  await stale.getByRole("button", { name: "Save question decisions" }).click();
  await expect(stale.getByRole("alert").filter({ hasText: /Feature map changed/ })).toBeVisible();
  expect(JSON.parse(await readFile(shop.file, "utf8"))).toEqual(saved);
});
