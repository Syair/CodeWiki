/** Change the registry or the reviewed bytes while the dialog stays open. */
import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newPageId } from "../src/lib/wiki/page/id";

const scenarios = [
  "same page", "unrelated default", "legacy switch", "shared rebind",
  "replaced page", "changed text", "changed citation", "unrelated file",
] as const;

async function repo(cwd: string, projectId: string | null, pageId: string, name: string) {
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
  git("add", ".codewiki");
  git("commit", "-qm", "Test Page");
  return { cwd, source, file, original };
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
    const a = await repo(testInfo.outputPath("north"), projectId, pageId, "north");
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
      await expect(page.getByRole("heading", { name: "north account", exact: true })).toBeVisible();
      const stale = page.getByRole("link", { name: "north account" }).getByTitle(/^Stale/);
      if (scenario === "same page") await expect(stale.first()).toBeVisible();
      await page.getByRole("button", { name: "Regenerate…" }).click();
      const confirm = page.getByRole("button", { name: "Content is still accurate" });
      await expect(confirm).toBeVisible();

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
      const control = scenario === "same page" || scenario === "unrelated default" || scenario === "unrelated file";
      expect.soft(await readFile(b.file, "utf8"), "No other repository may be stamped").toBe(b.original);
      if (control) {
        expect(answer.status()).toBe(200);
        expect(await readFile(a.file, "utf8")).toContain("verified_at_sha:");
        if (scenario === "same page") {
          await page.getByRole("button", { name: "Done — show Page" }).click();
          await expect(stale).toHaveCount(0);
        }
      } else {
        expect.soft(await readFile(a.file, "utf8"), "Require a new review if the target changed").toBe(prior);
        expect(answer.status(), "Reject a stale confirmation").toBe(409);
        await expect(page.getByRole("button", { name: "Reload to review" })).toBeVisible();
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
