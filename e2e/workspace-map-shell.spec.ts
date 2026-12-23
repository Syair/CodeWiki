import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { blockingViolations, buttonsSettled } from "./helpers";

/**
 * Journey: exploring a Workspace's Feature map in its shell (COD-303). A
 * Feature, a Connection or an External opens in a panel beside the map (under
 * it on a phone), each a URL that Back and a reload keep; each kind of line
 * can be left off the canvas; and none of it writes anything.
 *
 * The suite's server reads the machine's registry, so this spec registers two
 * scratch checkouts, each with a Feature map of one Feature, and a Workspace
 * over them whose `workspace-map.json` holds an External and two Connections,
 * one of them written by an Agent and not verified. All of it is removed when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let folder: string;
let workspaceId: string;
const paths: string[] = [];

const FEATURES = { web: { id: "01M9MS0000000000000000000A", name: "Check out" }, api: { id: "01M9MS0000000000000000000B", name: "Fulfil an order" } };
const EXTERNAL = { key: "n8n:shell-sync", name: "Shell sync workflow" };
const CONNECTIONS = { published: "01M9MS000000000000000000C1", triggered: "01M9MS000000000000000000C2" };
const PUBLISHES = `${FEATURES.web.name} in shell-web publishes to ${EXTERNAL.name}.`;
const TRIGGERS = `${EXTERNAL.name} triggers ${FEATURES.api.name} in shell-api.`;

function featureMap(mapId: string, featureId: string, name: string, file = "package.json") {
  return JSON.stringify({
    schemaVersion: 3,
    mapId,
    appScope: "A shop.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [
      {
        featureId,
        name,
        handsOverTo: [],
        userGoal: `Goal of ${name}.`,
        actor: "A shopper",
        expectedOutcome: `Outcome of ${name}.`,
        boundary: `Boundary of ${name}.`,
        nonGoals: [],
        domainId: null,
        evidence: [{ reference: { kind: "file", path: file }, capture: { state: "uncaptured" } }],
        pages: [],
        stateCharts: { applicability: "not-applicable", reason: "One step." },
      },
    ],
    retiredFeatures: [],
  });
}

const write = (method: "post" | "delete", url: string, data: object) => api[method](url, { data, headers: { Origin: origin } });

async function checkout(name: string, mapId: string, feature: { id: string; name: string }): Promise<string> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  expect((await write("post", "/api/projects", { path, name })).ok()).toBe(true);
  paths.push(path);
  expect((await write("post", "/api/projects/id", { path })).ok()).toBe(true);
  await writeFile(join(path, ".codewiki", "feature-map.json"), featureMap(mapId, feature.id, feature.name));
  return path;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-map-shell-"));
  const web = await checkout("shell-web", "01M9MS00000000000000000M0A", FEATURES.web);
  const apiPath = await checkout("shell-api", "01M9MS00000000000000000M0B", FEATURES.api);
  const registry = (await (await api.get("/api/projects")).json()) as { projects: { path: string; projectId: string | null }[] };
  const idOf = (path: string) => registry.projects.find((project) => project.path === path)!.projectId!;
  folder = join(scratch, "shell");
  const created = await write("post", "/api/workspaces", { name: "E2E map shell", members: [web, apiPath], location: folder });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  await writeFile(
    join(folder, "workspace-map.json"),
    JSON.stringify({
      schemaVersion: 4,
      externals: [{ key: EXTERNAL.key, kind: "workflow", name: EXTERNAL.name, note: "Runs every hour." }],
      connections: [
        {
          connectionId: CONNECTIONS.published,
          from: { kind: "feature", projectId: idOf(web), featureId: FEATURES.web.id },
          to: { kind: "external", key: EXTERNAL.key },
          verb: "publishes-to",
          note: "On every order.",
          evidence: [],
        },
        {
          connectionId: CONNECTIONS.triggered,
          from: { kind: "external", key: EXTERNAL.key },
          to: { kind: "feature", projectId: idOf(apiPath), featureId: FEATURES.api.id },
          verb: "triggers",
          note: "",
          evidence: [],
          unverified: true,
        },
      ],
      handOvers: [],
    }),
    "utf8",
  );
});

test.afterAll(async () => {
  if (workspaceId) await write("delete", "/api/workspaces", { id: workspaceId });
  for (const path of paths) await write("delete", "/api/projects", { path });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

const mapUrl = () => `/w/${encodeURIComponent(workspaceId)}/map`;
const saved = () => readFile(join(folder, "workspace-map.json"), "utf8");

/** Every request the page sends that is not a read. */
function writesOf(page: Page): Request[] {
  const writes: Request[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && request.method() !== "HEAD") writes.push(request);
  });
  return writes;
}

/** Wait until the map has hydrated, so a click on a box is a client navigation. */
async function openMap(page: Page, path = mapUrl()) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "E2E map shell: Feature map" })).toBeVisible();
  await buttonsSettled(page);
}

test("a Feature, a Connection and an External each open in the panel, keep Back and reload, and write nothing", async ({ page }) => {
  const before = await saved();
  const writes = writesOf(page);
  await openMap(page);

  await page.locator(`[data-feature-box='${FEATURES.web.name}']`).click();
  await expect(page).toHaveURL(/\/map\?m=[0-9A-Z]{26}&f=01M9MS0000000000000000000A$/);
  const feature = page.getByRole("complementary", { name: FEATURES.web.name });
  await expect(feature).toBeVisible();
  await expect(feature.getByRole("heading", { level: 2, name: FEATURES.web.name })).toBeFocused();
  await expect(feature).toContainText("Feature of shell-web");
  await expect(feature.locator("[data-feature-evidence]")).toContainText("package.json");
  await expect(feature.locator("[data-open-in-project]")).toHaveAttribute("href", /^\/p\/[0-9A-Z]{26}\/wiki\/features\//);

  // The Agent-written Connection: what it asserts, its evidence, its review and its drift, apart.
  await page.locator("[data-connections-drawn]").getByRole("link", { name: `Details: ${TRIGGERS} Not verified.` }).click();
  await expect(page).toHaveURL(new RegExp(`/map\\?c=${CONNECTIONS.triggered}$`));
  const connection = page.getByRole("complementary", { name: TRIGGERS });
  await expect(connection.locator("[data-connection-review='unverified']")).toContainText("no person has approved it");
  await expect(connection.locator("[data-connection-source]")).toContainText("No code cited");
  await expect(connection.locator("[data-connection-drift-state]")).toHaveAttribute("data-connection-drift-state", "none");

  await page.locator(`[data-external-box='${EXTERNAL.key}']`).click();
  await expect(page).toHaveURL(/\/map\?x=n8n%3Ashell-sync$/);
  await expect(page.getByRole("complementary", { name: EXTERNAL.name })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/map\\?c=${CONNECTIONS.triggered}$`));
  await expect(page.getByRole("complementary", { name: TRIGGERS })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("complementary", { name: TRIGGERS })).toBeVisible();

  expect(writes.map((request) => `${request.method()} ${request.url()}`)).toEqual([]);
  expect(await saved()).toBe(before);
});

test("Escape closes the panel as its Close does, and focus returns to the box that opened it", async ({ page }) => {
  await openMap(page);
  const box = page.locator(`[data-feature-box='${FEATURES.web.name}']`);
  await box.click();
  await expect(page.getByRole("heading", { level: 2, name: FEATURES.web.name })).toBeFocused();
  // The panel narrows the canvas; the picked box is still on it.
  await expect(box).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(new RegExp(`${mapUrl()}$`));
  await expect(page.getByRole("complementary", { name: FEATURES.web.name })).toBeHidden();
  await expect(box).toBeFocused();
});

test("each kind of line can be left off the canvas, which changes nothing stored and keeps every list", async ({ page }) => {
  const before = await saved();
  const writes = writesOf(page);
  await openMap(page);
  const arrows = page.locator("g[data-flow-arrow][data-arrow-kind='connection']");
  await expect(arrows).toHaveCount(2);
  await expect(arrows.first()).toBeVisible();

  await page.getByRole("button", { name: "Connections", pressed: true }).click();
  await expect(arrows.first()).toBeHidden();
  await expect(page.locator(`[data-connection-label='connection:${CONNECTIONS.published}']`)).toBeHidden();
  await expect(page.locator("[data-map-filter-status]")).toContainText("Not drawn: Connections.");
  // The lists under the map still name every Connection.
  await expect(page.locator("[data-connections-drawn] [data-connection-item]")).toHaveCount(2);
  await expect(page.locator("[data-connections-drawn]")).toContainText(PUBLISHES);

  // Presentation only: a reload draws every line again, and nothing was sent or stored.
  await page.reload();
  await expect(arrows.first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Connections", pressed: true })).toBeVisible();
  expect(writes).toEqual([]);
  expect(await saved()).toBe(before);
});

test("the panel stacks under the map on a phone, and the screen does not scroll sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openMap(page, `${mapUrl()}?c=${CONNECTIONS.published}`);
  const panel = page.getByRole("complementary", { name: PUBLISHES });
  await expect(panel).toBeVisible();
  const canvasBox = (await page.locator("[data-map-canvas-area]").boundingBox())!;
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox.y).toBeGreaterThan(canvasBox.y + canvasBox.height - 1);
  const content = page.getByRole("region", { name: "Workspace Feature map", exact: true });
  expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "screenshots/mobile-18-workspace-map-connection-stacked.png" });
  }
});

/** A theme switch fades colours over a moment; a shot or a scan taken mid-fade shows neither theme. */
async function transitionsDone(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))));
}

for (const [name, query, panelName] of [
  // A Feature is selected by a click: its member's Project id is minted at setup.
  ["feature", () => "", FEATURES.web.name],
  ["connection", () => `c=${CONNECTIONS.published}`, PUBLISHES],
  ["external", () => `x=${encodeURIComponent(EXTERNAL.key)}`, EXTERNAL.name],
] as const) {
  test(`the map with a selected ${name} has no serious accessibility violations beside its panel`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    if (name === "feature") {
      await openMap(page);
      await page.locator(`[data-feature-box='${FEATURES.web.name}']`).click();
    } else {
      await openMap(page, `${mapUrl()}?${query()}`);
    }
    const panel = page.getByRole("complementary", { name: panelName });
    await expect(panel).toBeVisible();
    // Beside the map on a wide screen.
    const canvasBox = (await page.locator("[data-map-canvas-area]").boundingBox())!;
    expect((await panel.boundingBox())!.x).toBeGreaterThan(canvasBox.x + canvasBox.width - 1);
    await buttonsSettled(page);
    // Light only: the map's other controls hold a filled primary button, which fails dark contrast (COD-232).
    expect(await blockingViolations(page)).toEqual([]);
    if (process.env.CODEWIKI_SHOTS) {
      await transitionsDone(page);
      await page.screenshot({ path: `screenshots/desktop-18-workspace-map-${name}-light.png` });
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/dark/);
      await transitionsDone(page);
      await page.screenshot({ path: `screenshots/desktop-18-workspace-map-${name}-dark.png` });
    }
  });
}

/** A finished Relationship discovery run waiting for review with one candidate, as the run endpoint answers it. */
function discoveryRun(projectIds: [string, string]) {
  const evidence = {
    id: `e_${"1".repeat(64)}`, method: "POST", requestPath: "/api/orders", routePath: "/api/orders",
    caller: { path: "src/cart.ts", line: 7, attribution: "symbol" }, route: { path: "src/app/api/orders/route.ts", line: 3, attribution: "symbol" },
    preferred: true, routeMatch: "exact", ownership: "inferred", ownershipReason: "Inferred from the route's file.", alternativeRoutes: 0,
    competingRoutes: [], routingComplete: true,
  };
  const end = (projectId: string, memberName: string, feature: { id: string; name: string }) => ({
    projectId, featureId: feature.id, memberName, featureName: feature.name, goal: "", boundary: "",
  });
  return {
    id: "e2e-discovery-run", workspaceId, phase: "complete", step: "finished",
    agent: { id: "deepseek", model: null, effort: null },
    startedAt: "", updatedAt: "", lastActivityAt: "", heartbeatAt: "",
    usage: { requests: 1, calls: 1 },
    diagnostics: {
      discovered: 1, lowerBound: false, duplicateApproved: 0, duplicateUnverified: 0, evaluated: 1, validated: 1, unjudged: 0,
      deferredByTokens: 0, deferredByRows: 0, deferredByCalls: 0, remainingUnattempted: 0, samplesOmitted: 0, unresolvedOwnership: 0,
      unresolvedRequests: 0, unmatchedRequests: 0, pairsDeferred: 0, routeComparisons: 1, incompleteRouteShapes: 0,
      incompleteRouteRequests: 0, gaps: [], gapsOmitted: 0, budgetStop: null, mode: "native",
    },
    proposal: {
      workspaceRevision: "none",
      rows: [{
        candidateId: `c_${"1".repeat(64)}`, verb: "calls",
        from: end(projectIds[0], "shell-web", FEATURES.web), to: end(projectIds[1], "shell-api", FEATURES.api),
        evidence: [evidence], omittedSamples: 0, decision: "connection", evidenceIds: [evidence.id], justification: "The cart posts the order.",
        committable: true, ownershipConfirmed: false, reason: null,
      }],
    },
  };
}

test("a discovery proposal shows on the Overview only while it waits, and is reviewed on the map without a write", async ({ page }) => {
  const registry = (await (await api.get("/api/projects")).json()) as { projects: { path: string; projectId: string | null }[] };
  const ids = paths.map((path) => registry.projects.find((project) => project.path === path)!.projectId!) as [string, string];
  const writes = writesOf(page);

  // No run yet: the Overview says nothing of discovery.
  await page.goto(`/w/${encodeURIComponent(workspaceId)}`);
  await expect(page.getByRole("heading", { level: 1, name: "E2E map shell" })).toBeVisible();
  await buttonsSettled(page);
  await expect(page.locator("[data-discovery-summary]")).toHaveCount(0);

  // A proposal waits (the run endpoint answered here: a real run needs an Agent).
  await page.route("**/api/workspaces/relationship-discovery?id=*", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { run: discoveryRun(ids) } }) : route.fallback(),
  );
  await page.reload();
  const summary = page.locator("[data-discovery-summary]");
  await expect(summary.getByRole("status")).toContainText("1 discovered candidate waits for your review, 1 ready to approve.");
  await summary.getByRole("link", { name: "Review it on the Feature map" }).click();
  await expect(page).toHaveURL(/\/map#relationship-discovery$/);
  const discovery = page.locator("#relationship-discovery");
  await expect(discovery.getByRole("list", { name: "Discovered candidates" })).toBeVisible();
  await buttonsSettled(page);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await discovery.scrollIntoViewIfNeeded();
    await transitionsDone(page);
    await page.screenshot({ path: "screenshots/desktop-18-workspace-map-discovery-review.png" });
  }
  // Reading the proposal approved nothing: no write was sent.
  expect(writes).toEqual([]);
});

// Review finding 3 of PR #216: focus follows a keyboard selection, and returns where it came from on close.
test("keyboard focus lands on the first panel a box opens, comes back to the box on close, and a deep link moves nothing", async ({ page }) => {
  await openMap(page, `${mapUrl()}?c=${CONNECTIONS.published}`);
  await expect(page.getByRole("complementary", { name: PUBLISHES })).toBeVisible();
  // A shared link is no selection made on this page: focus stays where the page starts it.
  await expect(page.getByRole("heading", { level: 2, name: PUBLISHES })).not.toBeFocused();

  await openMap(page);
  const box = page.locator(`[data-feature-box='${FEATURES.web.name}']`);
  await box.focus();
  await page.keyboard.press("Enter");
  const heading = page.getByRole("complementary", { name: FEATURES.web.name }).getByRole("heading", { level: 2 });
  await expect(heading).toBeFocused();

  const close = page.getByRole("complementary", { name: FEATURES.web.name }).getByRole("link", { name: "Close" });
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${mapUrl().replace(/[~.]/g, "\\$&")}$`));
  await expect(page.locator("[data-map-detail-panel]")).toHaveCount(0);
  await expect(box).toBeFocused();
});

// Review of PR #216, second pass: the label that opened a Connection is hidden by its filter before Close.
test("closing a panel whose opener a filter hid sends focus to the canvas's first switch", async ({ page }) => {
  await openMap(page);
  await page.locator(`[data-connection-label='connection:${CONNECTIONS.published}']`).click();
  const panel = page.getByRole("complementary", { name: PUBLISHES });
  await expect(panel).toBeVisible();
  await page.getByRole("button", { name: "Connections", pressed: true }).click();
  await expect(page.locator(`[data-connection-label='connection:${CONNECTIONS.published}']`)).toBeHidden();
  await panel.getByRole("link", { name: "Close" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-map-detail-panel]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hand-overs" })).toBeFocused();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=CodeWiki e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd, stdio: "pipe" });

/** A checkout of `files`, committed, registered as `name`, with a Project id minted unless `projectId` writes one. */
async function scratchCheckout(dir: string, name: string, files: Record<string, string>, projectId?: string): Promise<string> {
  const path = join(scratch, dir);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(path, ...file.split("/").slice(0, -1)), { recursive: true });
    await writeFile(join(path, ...file.split("/")), text);
  }
  if (projectId) await writeFile(join(path, ".codewiki", "policy.json"), JSON.stringify({ project: { id: projectId } }), "utf8");
  git(path, "init", "-q", "-b", "main");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  expect((await write("post", "/api/projects", { path, name })).ok()).toBe(true);
  paths.push(path);
  if (!projectId) expect((await write("post", "/api/projects/id", { path })).ok()).toBe(true);
  return path;
}

// PR #216 and COD-332: only a link back to the checkout that supplied the Feature is usable.
test("a shared Project id selects the bound twin in either order and never links a different checkout", async ({ page }) => {
  const twinId = `01M9MS${"0".repeat(19)}T`;
  const featureId = "01M9MS000000000000000000F1";
  const drawn = await scratchCheckout("twin-drawn", "twin-drawn", {
    ".codewiki/feature-map.json": featureMap("01M9MS00000000000000000M1A", featureId, "Drawn twin's Feature"),
    "package.json": "{}\n",
  }, twinId);
  const bound = await scratchCheckout("twin-bound", "twin-bound", {
    ".codewiki/feature-map.json": featureMap("01M9MS00000000000000000M1B", featureId, "Bound twin's Feature"),
    "package.json": "{}\n",
  }, twinId);
  expect((await write("post", "/api/projects/binding", { projectId: twinId, path: bound })).ok()).toBe(true);
  let boundLink = "";
  for (const [name, members] of [
    ["bound second", [drawn, bound]],
    ["bound first", [bound, drawn]],
    ["bound outside", [drawn, join(scratch, "shell-web")]],
  ] as const) {
    await test.step(name, async () => {
      const created = await write("post", "/api/workspaces", { name: `E2E twins ${name}`, members, location: join(scratch, name) });
      expect(created.ok()).toBe(true);
      const id = ((await created.json()) as { id: string }).id;
      try {
        await page.goto(`/w/${encodeURIComponent(id)}/map?m=${twinId}&f=${featureId}`);
        const canOpen = members.includes(bound);
        const panel = page.getByRole("complementary", { name: canOpen ? "Bound twin's Feature" : "Drawn twin's Feature" });
        await expect(panel).toBeVisible();
        const link = panel.locator("[data-open-in-project]");
        if (canOpen) {
          await expect(page.locator("[data-feature-box=\"Drawn twin's Feature\"]")).toHaveCount(0);
          await expect(link).toContainText("twin-bound");
          if (!boundLink) {
            boundLink = (await link.getAttribute("href"))!;
            await link.click();
            await expect(page.locator("[data-selected-feature] h3")).toHaveText("Bound twin's Feature");
          } else {
            await expect(link).toHaveAttribute("href", boundLink);
          }
        } else {
          await expect(link).toHaveCount(0);
          await expect(panel.locator("[data-open-in-project-gap]")).toContainText("does not open its checkout on this machine");
        }
      } finally {
        await write("delete", "/api/workspaces", { id });
      }
    });
  }
  expect((await write("post", "/api/projects/binding", { projectId: twinId, path: drawn, expectedPath: bound })).ok()).toBe(true);
  await page.goto(boundLink);
  await expect(page.getByRole("heading", { name: "This linked Feature is not opened" })).toBeVisible();
});

// Review finding 2 of PR #216: one long unbroken token in a name or a path breaks rather than widen the panel.
test("long member, Feature and route tokens wrap in each panel and the map's region on a phone", async ({ page }) => {
  const memberName = `M${"m".repeat(77)}`;
  const featureName = `F${"f".repeat(91)}`;
  const segment = "s".repeat(114);
  const callerId = "01M9MS000000000000000000K1";
  const calleeId = "01M9MS000000000000000000K2";
  const caller = await scratchCheckout("long-web", memberName, {
    "src/cart.ts": `export const send = () => fetch("/api/${segment}", { method: "POST" });\n`,
    "package.json": "{}\n",
  });
  const callee = await scratchCheckout("long-api", "long-api", {
    [`src/app/api/${segment}/route.ts`]: "export async function POST() {}\n",
    "package.json": "{}\n",
  });
  await writeFile(join(caller, ".codewiki", "feature-map.json"), featureMap("01M9MS00000000000000000MK1", callerId, featureName, "src/cart.ts"));
  await writeFile(
    join(callee, ".codewiki", "feature-map.json"),
    featureMap("01M9MS00000000000000000MK2", calleeId, "Serve it", `src/app/api/${segment}/route.ts`),
  );
  const registry = (await (await api.get("/api/projects")).json()) as { projects: { path: string; projectId: string | null }[] };
  const callerProject = registry.projects.find((project) => project.path === caller)!.projectId!;
  const location = join(scratch, "long");
  const created = await write("post", "/api/workspaces", { name: "E2E long tokens", members: [caller, callee], location });
  expect(created.ok()).toBe(true);
  const id = ((await created.json()) as { id: string }).id;
  const connectionId = "01M9MS00000000000000000CK1";
  const externalKey = `n8n:${"k".repeat(60)}`;
  await writeFile(
    join(location, "workspace-map.json"),
    JSON.stringify({
      schemaVersion: 4,
      externals: [{ key: externalKey, kind: "workflow", name: `E${"e".repeat(70)}`, note: "" }],
      connections: [
        {
          connectionId,
          from: { kind: "feature", projectId: callerProject, featureId: callerId },
          to: { kind: "external", key: externalKey },
          verb: "publishes-to",
          note: "",
          evidence: [],
        },
      ],
      handOvers: [],
    }),
    "utf8",
  );
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const fits = async (panelName: RegExp) => {
      const panel = page.getByRole("complementary", { name: panelName });
      await expect(panel).toBeVisible();
      expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth), `panel ${panelName}`).toBeLessThanOrEqual(1);
      const region = page.getByRole("region", { name: "Workspace Feature map", exact: true });
      expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth), `region ${panelName}`).toBeLessThanOrEqual(1);
      return panel;
    };
    await page.goto(`/w/${encodeURIComponent(id)}/map?m=${callerProject}&f=${callerId}`);
    const feature = await fits(new RegExp(`^${featureName}$`));
    // The call's route is listed in the panel, whole.
    await expect(feature.locator("[data-calls-out]")).toContainText(`/api/${segment}`);
    await expect(feature.locator("[data-open-in-project]")).toContainText(memberName);
    await page.goto(`/w/${encodeURIComponent(id)}/map?c=${connectionId}`);
    await fits(/ publishes to /);
    await page.goto(`/w/${encodeURIComponent(id)}/map?x=${encodeURIComponent(externalKey)}`);
    await fits(/^E{1}e+$/);
  } finally {
    await write("delete", "/api/workspaces", { id });
  }
});
