import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base } from "@playwright/test";
import { contentHash } from "../src/lib/code/hash";
import { newFeatureDomainId } from "../src/lib/wiki/feature-map/id";
import type { Feature } from "../src/lib/wiki/feature-map/schema";
import { newPageId } from "../src/lib/wiki/page/id";
import { featureWikiUrl, overviewFeatureWikiUrl } from "../src/lib/wiki/placement/reader-url";
import { testFeature, testMap } from "../src/test/feature-map";
import { createHermeticGit } from "../src/test/hermetic-git";

type Shop = { a: Feature; b: Feature; prefix: string };

const test = base.extend<{ shop: Shop }>({
  shop: async ({ request, baseURL, context }, runTest) => {
    const path = await mkdtemp(join(tmpdir(), "cw-review-"));
    const { gitOk, dispose } = await createHermeticGit();
    const headers = { Origin: baseURL! };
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
      await writeFile(join(wiki, "feature-map.json"), JSON.stringify(testMap([a, b], [
        { domainId, name: "Shopping", parentDomainId: null },
      ])));
      registered = (await request.post("/api/projects", { headers, data: { path } })).ok();
      expect(registered).toBe(true);
      await context.route("**/api/agents*", route => route.fulfill({ json: { agents: [] } }));
      await runTest({ a, b, prefix: `/p/${projectId}` });
    } finally {
      if (registered) {
        if (original) await request.post("/api/projects/current", { headers, data: { path: original } });
        await request.delete("/api/projects", { headers, data: { path } });
      }
      await dispose();
      await rm(path, { recursive: true, force: true, maxRetries: 3 });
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
