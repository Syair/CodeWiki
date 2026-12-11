import fs from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import vitestConfig from "../vitest.config";
import { COLLECTED_TESTS } from "../eslint.config.mjs";

/**
 * The rules an agent used to read in CLAUDE.md and now meets as lint errors
 * (eslint.config.mjs, `codewiki/*`). Each is asserted against a virtual file,
 * so the rule is pinned without a fixture on disk, and against the configs it
 * restates, so it cannot drift from what the runners actually do.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
const eslint = new ESLint({ cwd: repoRoot });

async function ruleIds(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, file) });
  return result.messages.map((message) => message.ruleId ?? message.message);
}

describe("COLLECTED_TESTS", () => {
  it("names exactly the vitest projects' include globs and Playwright's testDir", () => {
    const includes = (vitestConfig.test?.projects ?? []).flatMap((project) =>
      typeof project === "object" && "test" in project ? (project.test?.include ?? []) : [],
    );
    expect([...COLLECTED_TESTS.vitest].sort()).toEqual([...includes].sort());
    // Importing playwright.config.ts would isolate an e2e state profile in
    // this process, so its one setting is read as text.
    const testDir = /testDir: "\.\/([^"]+)"/.exec(fs.readFileSync(path.join(repoRoot, "playwright.config.ts"), "utf8"))?.[1];
    expect(COLLECTED_TESTS.playwright).toEqual([`${testDir}/**`]);
  });
});

describe("codewiki lint rules", { timeout: 60_000 }, () => {
  it("reports a src/lib module that no layer row or entry point places", async () => {
    expect(await ruleIds("src/lib/wiki/helpers.ts", "export const a = 1;\n")).toContain("codewiki/unplaced-module");
    expect(await ruleIds("src/lib/new-folder/a.ts", "export const a = 1;\n")).toContain("codewiki/unplaced-module");
    expect(await ruleIds("src/lib/wiki/search/a.ts", "export const a = 1;\n")).not.toContain("codewiki/unplaced-module");
    expect(await ruleIds("src/lib/git.ts", "export const a = 1;\n")).not.toContain("codewiki/unplaced-module");
  });

  it("reports a test-shaped file no runner collects", async () => {
    const code = 'import { it } from "vitest";\nit("runs", () => {});\n';
    expect(await ruleIds("src/lib/drift/check.spec.ts", code)).toContain("codewiki/uncollected-test");
    expect(await ruleIds("bench/check.test.ts", code)).toContain("codewiki/uncollected-test");
    expect(await ruleIds("src/lib/drift/check.test.ts", code)).not.toContain("codewiki/uncollected-test");
    expect(await ruleIds("e2e/check.spec.ts", code)).not.toContain("codewiki/uncollected-test");
  });

  it("reports an e2e literal that names a Page of the checked-in wiki", async () => {
    const index = JSON.parse(fs.readFileSync(path.join(repoRoot, ".codewiki/index.json"), "utf8")) as {
      pages: { slug: string; id: string }[];
    };
    const [page] = index.pages;
    expect(await ruleIds("e2e/a.spec.ts", `export const u = "/wiki/${page.slug}";\n`)).toContain(
      "codewiki/no-wiki-page-literal",
    );
    expect(await ruleIds("e2e/a.spec.ts", `export const u = \`/wiki/x--${page.id.toLowerCase()}\`;\n`)).toContain(
      "codewiki/no-wiki-page-literal",
    );
    expect(await ruleIds("e2e/a.spec.ts", 'export const u = "/wiki/features";\n')).not.toContain(
      "codewiki/no-wiki-page-literal",
    );
  });
});
