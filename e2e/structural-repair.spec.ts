import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { contentHash } from "../src/lib/code/hash";
import { newPageId } from "../src/lib/wiki/page/id";
import { testFeature, testMap } from "../src/test/feature-map";

test("a maintainer reviews a shifted range and replaces it with a symbol without an Agent", async ({
  page, request, baseURL,
}) => {
  const path = await mkdtemp(join(tmpdir(), "cw-repair-"));
  const headers = { Origin: baseURL! };
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=CodeWiki test", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false", ...args,
  ], { cwd: path, encoding: "utf8" }).trim();
  let registered = false;
  try {
    const source = "export function login() { return true; }";
    const file = join(path, "auth.ts");
    const wiki = join(path, ".codewiki");
    const manifest = join(wiki, "feature-map.json");
    await mkdir(wiki);
    const projectId = newPageId();
    await writeFile(join(wiki, "policy.json"), JSON.stringify({ project: { id: projectId } }));
    await writeFile(file, source + "\n");
    git("init", "-q", "-b", "main");
    git("add", "auth.ts");
    git("commit", "-qm", "Add login");
    const feature = testFeature("Sign in");
    feature.evidence = [{
      reference: { kind: "lines", path: "auth.ts", lines: [1, 1] },
      capture: {
        state: "captured", snapshot: { commit: git("rev-parse", "HEAD").slice(0, 12), clean: true },
        contentHash: contentHash(source), capturedAt: "2026-01-01T00:00:00.000Z",
      },
    }];
    const prior = JSON.stringify(testMap([feature]));
    await writeFile(manifest, prior);
    await writeFile(file, "// The first line no longer defines login.\n" + source + "\n");
    git("commit", "-qam", "Move login");
    const head = git("rev-parse", "HEAD").slice(0, 12);
    const added = await request.post("/api/projects", { headers, data: { path } });
    registered = added.ok();
    expect(registered).toBe(true);
    const writes: string[] = [];
    page.on("request", req => {
      if (req.method() === "POST") writes.push(new URL(req.url()).pathname);
    });
    // Hold the client bundle so the first click cannot race hydration.
    const scripts = /\/_next\/static\/.*\.js(?:\?|$)/;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(scripts, async route => {
      await gate;
      await route.continue();
    });
    const open = page.getByRole("button", { name: "Repair this Feature" });
    try {
      await page.goto(`/p/${projectId}/wiki/features/sign-in--${feature.featureId}`, { waitUntil: "commit" });
      await expect(open).toBeVisible();
      expect(await open.isDisabled(), "A click before the handler attaches would be lost").toBe(true);
    } finally {
      release();
    }
    await page.waitForLoadState("load");
    await page.unroute(scripts);
    const verdict = page.getByRole("heading", { name: /Map evidence/ });
    await expect(verdict).toContainText(/Stale/i);
    await open.click();
    await page.getByLabel("New Reference").fill("auth.ts#login");
    await page.getByRole("button", { name: "Review the repair" }).click();
    const review = page.locator("[data-structural-repair-review]");
    await expect(review).toContainText(head);
    await expect(review.locator("del")).toHaveText("auth.ts#L1-1");
    await expect(review.locator("ins")).toContainText("auth.ts#login");
    expect(await readFile(manifest, "utf8")).toBe(prior);
    await page.getByRole("button", { name: "Apply the repair" }).click();
    await expect(verdict).toContainText(/Fresh/i);
    expect(writes.filter(url => url.startsWith("/api/"))).toEqual(["/api/feature-map/repair", "/api/feature-map/repair"]);
    expect(JSON.parse(await readFile(manifest, "utf8")).features[0].evidence).toMatchObject([{
      reference: { kind: "symbol", path: "auth.ts", symbol: "login" },
      capture: { state: "captured", snapshot: { commit: head, clean: true } },
    }]);
  } finally {
    if (registered) await request.delete("/api/projects", { headers, data: { path } });
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }
});
