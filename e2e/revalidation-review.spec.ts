/** Change the registry or the reviewed bytes while the dialog stays open. */
import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newPageId } from "../src/lib/wiki/page/id";
import { canonicalPageUrl } from "../src/lib/wiki/page/page-url";
import { featureWikiUrl } from "../src/lib/wiki/placement/reader-url";
import { testFeature, testMap } from "../src/test/feature-map";

const scenarios = [
  "same page", "unrelated default", "legacy switch", "shared rebind",
  "replaced page", "changed text", "changed citation", "unrelated file", "rollup unavailable",
] as const;

async function repo(cwd: string, projectId: string | null, pageId: ReturnType<typeof newPageId>, name: string, link = false) {
  const wiki = join(cwd, ".codewiki");
  await mkdir(wiki, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "core.hooksPath=" + join(cwd, "no-hooks"), "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false",
    "-c", "user.email=test@example.invalid", "-c", "user.name=Workflow test", ...args,
  ], { cwd, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const source = join(cwd, "account.ts");
  await writeFile(source, 'export function account() {\n  return "' + name + '";\n}\n');
  git("add", "account.ts");
  git("commit", "-qm", "Test source");
  if (projectId) await writeFile(join(wiki, "policy.json"), JSON.stringify({ trunk: "main", project: { id: projectId } }));
  const file = join(wiki, "account.mdx");
  const original = [
    "---", "id: " + pageId, "title: " + name + " account", "type: flow",
    "purpose: Understand the account flow.", "generated_at_sha: " + git("rev-parse", "--short=12", "HEAD"),
    "references:", "  - kind: lines", "    path: account.ts", "    lines: [1, 3]",
    "    body_hash: 000000000000000a", "---", "", "## Opening the account", "",
    'This account uses the original rule. See <Citation path="account.ts" lines={[1,3]} /> for the code.',
    "", "## Details", "", "The checkout is " + name + ".", "",
  ].join("\n");
  await writeFile(file, original);
  const feature = testFeature("Open account", { files: ["account.ts"], pages: [{ state: "linked", pageId }] });
  if (link) await writeFile(join(wiki, "feature-map.json"), JSON.stringify(testMap([feature])));
  git("add", ".codewiki");
  git("commit", "-qm", "Test Page");
  return { cwd, source, file, original, feature };
}

test.describe.configure({ mode: "default" });
for (const scenario of scenarios) {
  test("revalidation | " + scenario, async ({ page, request, baseURL }, testInfo) => {
    if (!process.env.CODEWIKI_TEST_STATE_DIR || !baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) {
      throw new Error("Requires the isolated local CodeWiki Playwright profile");
    }
    const headers = { Origin: baseURL, Connection: "close" };
    const post = async (url: string, data: object) => {
      const r = await request.post(url, { data, headers });
      expect(r.ok(), await r.text()).toBe(true);
    };
    const shared = scenario === "shared rebind";
    const projectId = scenario === "legacy switch" ? null : newPageId();
    const pageId = newPageId();
    const offline = scenario === "rollup unavailable";
    const a = await repo(testInfo.outputPath("north"), projectId, pageId, "north", offline);
    const b = await repo(testInfo.outputPath("south"), shared ? projectId : null, shared ? pageId : newPageId(), "south");
    const previous = (await (await request.get("/api/projects", { headers })).json()).currentPath;
    const registered: string[] = [];
    try {
      for (const { cwd } of [a, b]) {
        await post("/api/projects", { path: cwd });
        registered.push(cwd);
      }
      await post("/api/projects/current", { path: a.cwd });
      if (shared) await post("/api/projects/binding", { projectId, path: a.cwd });
      const prefix = projectId ? "/p/" + projectId : "";
      await page.goto(prefix + "/wiki/account");
      // The legacy slug can redirect in the browser after the loading shell
      // appears. Finish that navigation before interacting with the reader.
      const canonical = prefix + canonicalPageUrl({ id: pageId, title: "north account" });
      await page.waitForURL(url => url.pathname === canonical, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "north account", exact: true })).toBeVisible();
      const stale = page.getByRole("link", { name: "north account" }).getByTitle(/^Stale/);
      if (scenario === "same page" || offline) await expect(stale.first()).toBeVisible();
      if (offline) await page.route("**/api/drift?all=1", route => route.fulfill({ status: 503, json: { error: "busy" } }));
      await page.getByRole("button", { name: "Regenerate…" }).click();
      const confirm = page.getByRole("button", { name: "Content is still accurate" });
      await expect(confirm).toBeVisible();
      if (scenario === "changed citation") {
        await page.getByText("Confirmation checks 1 source file").click();
        await expect(page.getByRole("dialog").getByText("account.ts", { exact: true })).toBeVisible();
      }

      // Change state after the person reads the Page but before the click.
      if (shared) await post("/api/projects/binding", { projectId, path: b.cwd, expectedPath: a.cwd });
      if (scenario === "legacy switch" || scenario === "unrelated default")
        await post("/api/projects/current", { path: b.cwd });
      if (scenario === "replaced page") await writeFile(a.file, a.original.replace(pageId, newPageId()));
      if (scenario === "changed text") await writeFile(a.file, a.original.replace("original rule", "unreviewed rule"));
      if (scenario === "unrelated file") await writeFile(join(a.cwd, "other.ts"), "export const x = 1;");
      if (scenario === "changed citation") await writeFile(a.source, 'export function account() {\n  return "unseen";\n}\n');
      const prior = await readFile(a.file, "utf8");
      const response = page.waitForResponse(r => r.url().endsWith("/api/revalidate/page"));
      await confirm.click();
      const answer = await response;
      const control = offline || scenario === "same page" || scenario === "unrelated default" || scenario === "unrelated file";
      expect.soft(await readFile(b.file, "utf8"), "No other repository may be stamped").toBe(b.original);
      if (control) {
        expect(answer.status()).toBe(200);
        expect(await readFile(a.file, "utf8")).toContain("verified_at_sha:");
        if (scenario === "same page" || offline) {
          await page.getByRole("button", { name: "Done — show Page" }).click();
          await expect(page.getByText("fresh", { exact: true }).first()).toBeVisible();
          await expect(stale).toHaveCount(0);
          if (offline) {
            const retry = page.getByRole("button", { name: "Retry freshness" });
            await expect(retry).toBeVisible();
            await page.unroute("**/api/drift?all=1");
            await retry.click();
          }
          await expect(page.getByText("Fresh — citations match the code", { exact: true })).toBeVisible();
          if (offline) {
            await page.goto(prefix + featureWikiUrl(a.feature));
            await expect(page.locator("[data-linked-page-state=fresh]").first()).toBeVisible();
            await page.goto(prefix + "/wiki/drift");
            await expect(page.getByRole("region", { name: "Wiki freshness summary" })).toContainText("0 of 1 citing");
          }
        }
      } else {
        expect.soft(await readFile(a.file, "utf8"), "Require a new review if the target changed").toBe(prior);
        expect(answer.status(), "Reject a stale confirmation").toBe(409);
        await expect(page.getByRole("button", { name: "Reload to review" })).toBeVisible();
        if (scenario === "changed citation") await expect(page.getByRole("dialog")).toContainText("Check account.ts");
        if (scenario === "changed text") await expect(page.getByRole("dialog")).toContainText("MDX line 16");
        if (scenario === "replaced page") await expect(page.getByRole("dialog")).toContainText("replaced or removed");
        if (scenario === "shared rebind" || scenario === "legacy switch") {
          await page.keyboard.press("Escape");
          const citation = page.waitForResponse(r => new URL(r.url()).pathname === "/api/source");
          await page.getByTitle("account.ts:1-3").first().click();
          const source = await citation;
          expect(source.status()).toBe(409);
          expect(await source.text()).not.toContain("south");
        }
      }
    } finally {
      if (previous) await post("/api/projects/current", { path: previous });
      for (const path of registered) await request.delete("/api/projects", { headers, data: { path } });
    }
  });
}
