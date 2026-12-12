import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations, buttonsSettled, MEMBER_READ_TIMEOUT } from "./helpers";
import { NOW, RUN } from "./generation-fixtures";

/**
 * Journey: Feature map generation over a Workspace's members (COD-271). A run
 * needs an Agent, so the run endpoint answers with a canned snapshot and
 * `/api/agents` offers one, whatever this machine has installed (COD-318);
 * what is under test is the section that starts it and sends each member's
 * reviewer to that member's own Feature map.
 *
 * The suite's server reads the machine's registry, so this spec makes one
 * workspace over the project under test, saved in a scratch folder, and
 * deletes both when it is done.
 */

type Registry = { projects: { path: string; canonicalPath?: string; projectId: string | null }[]; currentPath: string | null };

let origin: string;
let api: APIRequestContext;
let workspaceId: string;
let scratch: string;
let member: { identity: string; projectId: string | null };

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  const registry = (await (await api.get("/api/projects")).json()) as Registry;
  const current = registry.projects.find((p) => p.path === registry.currentPath)!;
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-workspace-run-"));
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E workspace generation", members: [current.path], location: join(scratch, "workspace") },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  const workspace = (await created.json()) as { id: string; members: string[] };
  workspaceId = workspace.id;
  member = { identity: workspace.members[0]!, projectId: current.projectId };
});

test.afterAll(async () => {
  await api.delete("/api/workspaces", { data: { id: workspaceId }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

async function fakeAgents(page: Page, cli?: "codex" | "claude") {
  const real = (await (await api.get("/api/agents")).json()) as { agents: { id: string; transport: string; api?: object }[] };
  // Offer exactly one Planning Agent, regardless of the runner's installed CLIs and keys.
  const agents = real.agents.map((agent) =>
    !cli && agent.transport === "api"
      ? { ...agent, available: true, api: { ...agent.api, credentialSource: "environment" } }
      : { ...agent, available: agent.id === cli },
  );
  await page.route("**/api/agents", (route) => route.fulfill({ json: { agents } }));
}

for (const cli of ["claude", "codex"] as const) {
  test(`Projects explains ${cli} checkout access before starting a run`, async ({ page }) => {
    await fakeAgents(page, cli);
    await page.goto(`/w/${encodeURIComponent(workspaceId)}/projects`, { timeout: MEMBER_READ_TIMEOUT });
    const generate = page.getByRole("button", { name: "Generate project Feature maps" });
    await expect(generate).toBeEnabled();
    await expect(generate).toHaveAccessibleDescription(/other checkouts and files outside/);
    await expect(page.getByText(/CodeWiki cannot restrict those reads/)).toBeVisible();
  });
}

test("a Workspace starts its members' Feature map generation, and sends each review to its member", async ({ page }) => {
  test.skip(!member.projectId, "the wiki under test has no Project id, so its proposal has no address");
  await fakeAgents(page);
  let checkout: string | null = null;
  let started: unknown = null;
  await page.route("**/api/workspaces/feature-map?id=*", async (route) => {
    const request = route.request();
    if (request.method() === "POST") started = request.postDataJSON();
    const snapshot = {
      ...RUN,
      id: "workspace-feature-map-generation-e2e",
      projectPath: `workspace:${workspaceId}`,
      workspaceId,
      workspaceName: "E2E workspace generation",
      members: [
        {
          identity: member.identity,
          name: "This project",
          path: member.identity,
          projectId: member.projectId,
          checkout,
          status: "review",
          trigger: "discovery",
          step: "review",
          failedStep: null,
          runId: "feature-map-generation-e2e",
          addedFeatures: 2,
          skip: null,
          error: null,
          usage: { calls: 2, promptTokens: 41200, outputTokens: 6300 },
        },
      ],
      updatedAt: NOW,
    };
    await route.fulfill({
      json: request.method() === "POST" ? snapshot : { run: started ? snapshot : null },
      status: request.method() === "POST" ? 202 : 200,
    });
  });

  // The generation controls are on the Projects screen (COD-302).
  await page.goto(`/w/${encodeURIComponent(workspaceId)}/projects`, { timeout: MEMBER_READ_TIMEOUT });
  const section = page.getByRole("region", { name: "Feature maps" });
  await expect(section).toBeVisible();
  // Scanned once the generate button has finished fading in, not mid-fade (COD-314).
  await buttonsSettled(page);
  expect(await blockingViolations(page)).toEqual([]);

  const generate = section.getByRole("button", { name: "Generate project Feature maps" });
  await expect(generate).toBeEnabled({ timeout: 30_000 });
  await expect(generate).not.toHaveAccessibleDescription(/other checkouts/);
  const own = page.locator(`a[href^="/p/${member.projectId}/wiki/features?checkout="]`).first();
  const href = await own.getAttribute("href");
  checkout = new URL(href!, origin).searchParams.get("checkout");
  expect(checkout).toMatch(/^[a-f0-9]{64}$/);
  await generate.click();

  const review = section.getByRole("link", { name: /^Review the proposal in / });
  await expect(review).toHaveAttribute("href", href!);
  expect(started).toMatchObject({ members: [member.identity] });
  expect(await blockingViolations(page)).toEqual([]);

  // For visual review only (see screenshots.spec.ts): the section alone, so no checkout path is in the shot.
  if (process.env.CODEWIKI_SHOTS) {
    await section.screenshot({ path: "screenshots/desktop-12-workspace-feature-maps-light.png" });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveClass(/dark/);
    // No dark-theme scan here: every primary button fails it today (COD-232).
    await section.screenshot({ path: "screenshots/desktop-12-workspace-feature-maps-dark.png" });
  }
});
