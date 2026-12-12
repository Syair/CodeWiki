import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { MERMAID_RENDER_PACKAGES } from "../scripts/mermaid-runtime-packages.mjs";
import { TREE_SITTER_PACKAGES } from "../src/lib/code/grammars.mjs";
import { createFakeAgent } from "../src/test/agents";
import type { PlanningLifecycleDeps } from "../src/lib/wiki/planning/planning-ops";
import { projectUrl } from "./helpers";

test("two reviewers see a rename and deletion before approving the exact surviving Page", async ({
  page, context,
}, testInfo) => {
  test.setTimeout(120_000);
  // Playwright's CommonJS transform cannot import the ESM grammar and MDX
  // loaders. Bundle the actual operations once, with a shared review store.
  const outfile = testInfo.outputPath("planning.cjs");
  await build({
    stdin: {
      contents: 'export * from "./src/lib/wiki/planning/planning-ops"; export * from "./src/lib/wiki/planning/outline-state";',
      resolveDir: process.cwd(),
    },
    outfile, bundle: true, platform: "node", format: "cjs", target: "node20.9",
    external: [...TREE_SITTER_PACKAGES, ...MERMAID_RENDER_PACKAGES, "*.css"],
    define: { "import.meta.url": "undefined", __CODEWIKI_TEST_ENDPOINTS__: "false" },
  });
  const { editOutline, approveOutlineWithBacklog, clearOutlineStates, getState, patchState, publicSnapshot } =
    createRequire(__filename)(outfile) as typeof import("../src/lib/wiki/planning/planning-ops") &
      typeof import("../src/lib/wiki/planning/outline-state");
  const cwd = testInfo.outputPath("review");
  const wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  const batches: string[][] = [];
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected Planning operation"); };
  const deps: PlanningLifecycleDeps = {
    resolveAgent: async () => ({ ok: true, agent: createFakeAgent({ respond: [] }) }),
    runBatch: async () => { batches.push(getState(cwd).batch.map(p => p.id + "/" + p.title)); },
    retryOnePage: unexpected, buildCoverage: unexpected, buildCoverageGraph: unexpected, runCategorization: unexpected,
  };
  patchState(cwd, {
    phase: "review",
    draftPages: ["Accounts", "Invoices"].map((title, i) => ({
      id: "draft-" + i, origin: "agent", type: "flow", topic: title, title, purpose: "", candidate_references: [],
    })),
  });
  const other = await context.newPage();
  try {
    let failNextEdit = true;
    await context.route("**/api/agents*", route => route.fulfill({ json: { agents: [
      { id: "codex", name: "Codex", transport: "cli", available: true, version: null },
    ] } }));
    await context.route("**/api/outline/**", async route => {
      const req = route.request();
      if (req.method() === "GET") return route.fulfill({ json: publicSnapshot(cwd) });
      const { reviewRevision, ...body } = req.postDataJSON();
      const editing = req.url().endsWith("/edit");
      if (editing && failNextEdit) {
        failNextEdit = false;
        return route.fulfill({ status: 503, json: { error: "Test edit unavailable" } });
      }
      if (!editing && !req.url().endsWith("/approve")) return route.abort();
      const result = editing
        ? editOutline({ cwd, action: body, reviewRevision })
        : await approveOutlineWithBacklog({ ...body, cwd, wikiDir, reviewRevision, authority: "human" }, deps);
      return result.ok ? route.fulfill({ json: result.snapshot })
        : route.fulfill({ status: 409, json: { error: result.error.message } });
    });
    const url = await projectUrl(page, "/wiki/plan");
    await Promise.all([page.goto(url), other.goto(url)]);
    const approveBoth = page.getByRole("button", { name: "Approve 2 pages", exact: true });
    const approveOne = page.getByRole("button", { name: "Approve 1 page", exact: true });
    await expect(approveBoth).toBeEnabled();
    await page.getByRole("button", { name: "Deselect page" }).last().click();
    await expect(approveOne).toBeEnabled();
    await page.reload();
    await expect(approveOne).toBeEnabled();
    await page.getByRole("button", { name: "Select page", exact: true }).click();

    const title = other.getByTitle("Rename this page");
    const field = other.getByRole("textbox", { name: "Page title" });
    await title.click();
    await field.fill("Account settings");
    await field.press("Enter");
    await expect(other.getByText(/Test edit unavailable/)).toBeVisible();
    await expect(field).toHaveValue("Account settings");
    await expect(other.getByRole("button", { name: "Approve 2 pages" })).toBeDisabled();
    await field.press("Enter");
    await expect(title).toHaveText("Account settings");

    const reviewLatest = page.getByRole("button", { name: "Review updated drafts" });
    await approveBoth.click();
    await expect(page.getByText("Accounts → Account settings", { exact: true })).toBeVisible();
    expect(batches).toEqual([]);
    await reviewLatest.click();
    await expect(page.getByTitle("Rename this page")).toHaveText("Account settings");

    await other.getByRole("button", { name: "Remove this run", exact: true }).first().click();
    await expect(title).toHaveText("Invoices");
    await approveBoth.click();
    await expect(page.getByText(/Removed.*Account settings/)).toBeVisible();
    expect(batches).toEqual([]);
    await reviewLatest.click();
    await expect(page.getByTitle("Rename this page")).toHaveText("Invoices");
    await approveOne.click();
    await expect.poll(() => batches).toEqual([["draft-1/Invoices"]]);
  } finally {
    await other.close();
    await context.unrouteAll({ behavior: "wait" });
    clearOutlineStates(cwd);
  }
});
