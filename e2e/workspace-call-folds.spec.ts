import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations } from "./helpers";

/**
 * Journey: API calls folded into the approved **Connection** that cites
 * them (COD-296). Repo A's code logs in (POST) and out (DELETE) against
 * routes repo B serves, and its Feature hands over to B's. A person has
 * added one `calls` Connection between the two Features citing the POST's
 * request and route. The map draws that request as the Connection, its
 * label counting it, and the DELETE as a dotted call arrow beside the
 * Hand-over; the Connection lists the folded request; the switch draws the
 * raw arrows again and keeps doing so while a Feature is selected. Reading
 * the map writes nothing to any map, and axe passes in both views.
 *
 * The suite's server reads the machine's registry, so this spec registers
 * two scratch checkouts, each a git repository with one commit, and a
 * workspace over them, and removes all three when done. Elements are found
 * by role and position, never by a Feature's name.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
const paths: string[] = [];
let folder: string;
let workspaceId: string;
let maps: string[];

const LOGIN_TS = [
  'export const logIn = () => fetch("/api/session", { method: "POST" });',
  'export const logOut = () => fetch("/api/session", { method: "DELETE" });',
  "",
].join("\n");
const ROUTE_TS = "export async function POST() {}\nexport async function DELETE() {}\n";
const SIGN_IN = "01M9FD0000000000000000000A";
const SESSION = "01M9FD0000000000000000000B";

function featureMap(mapId: string, featureId: string, name: string, file: string, handsOverTo: unknown[]) {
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
        handsOverTo,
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

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=CodeWiki e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd, stdio: "pipe" });

/** Register a scratch checkout with one committed source file and a Project id; its Project id. */
async function checkout(name: string, file: string, text: string): Promise<string> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await mkdir(join(path, ...file.split("/").slice(0, -1)), { recursive: true });
  await writeFile(join(path, ...file.split("/")), text);
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  git(path, "init", "-q", "-b", "main");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  const added = await api.post("/api/projects", { data: { path, name }, headers: { Origin: origin } });
  expect(added.ok()).toBe(true);
  paths.push(path);
  const minted = await api.post("/api/projects/id", { data: { path }, headers: { Origin: origin } });
  expect(minted.ok()).toBe(true);
  return ((await minted.json()) as { projectId: string }).projectId;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-call-folds-"));
  const web = await checkout("fold-web", "src/login.ts", LOGIN_TS);
  const shop = await checkout("fold-api", "src/app/api/session/route.ts", ROUTE_TS);
  maps = [join(paths[0]!, ".codewiki", "feature-map.json"), join(paths[1]!, ".codewiki", "feature-map.json")];
  await writeFile(maps[0]!, featureMap("01M9FD00000000000000000M0A", SIGN_IN, "Sign in", "src/login.ts", [{ projectId: shop, featureId: SESSION }]));
  await writeFile(maps[1]!, featureMap("01M9FD00000000000000000M0B", SESSION, "Open a session", "src/app/api/session/route.ts", []));
  folder = join(scratch, "shop");
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E call folds", members: paths, location: folder },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  // Added in the app, so approved and captured: it cites the POST's request and route, not the DELETE's.
  const added = await api.post(`/api/workspaces/connections?id=${encodeURIComponent(workspaceId)}`, {
    data: {
      baseRevision: "none",
      connection: {
        from: { kind: "feature", projectId: web, featureId: SIGN_IN },
        to: { kind: "feature", projectId: shop, featureId: SESSION },
        verb: "calls",
        note: "Opens the session.",
        evidence: [
          { projectId: web, reference: { kind: "symbol", path: "src/login.ts", symbol: "logIn" } },
          { projectId: shop, reference: { kind: "symbol", path: "src/app/api/session/route.ts", symbol: "POST" } },
        ],
      },
    },
    headers: { Origin: origin },
  });
  expect(added.ok(), await added.text()).toBe(true);
});

test.afterAll(async () => {
  await api.delete("/api/workspaces", { data: { id: workspaceId }, headers: { Origin: origin } });
  for (const path of paths) await api.delete("/api/projects", { data: { path }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

const callArrows = (page: Page) => page.locator("g[data-flow-arrow][data-arrow-kind='call']");
const connectionLabel = (page: Page) => page.locator("[data-connection-label]").first();
const stored = () => Promise.all([join(folder, "workspace-map.json"), ...maps].map((file) => readFile(file)));

/** Press the switch until it reads pressed: a click the instant a route paints can land before hydration. */
async function showRaw(page: Page) {
  const toggle = page.getByRole("button", { name: "Show raw API-call arrows" });
  await expect(async () => {
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true", { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

test("a request the approved Connection cites is drawn as it, the rest stay arrows, and the raw arrows are one switch away", async ({ page }, testInfo) => {
  const before = await stored();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/w/${encodeURIComponent(workspaceId)}/map`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  // Folded: the Connection counts the POST, the DELETE is the one dotted arrow, the Hand-over its own line.
  const toggle = page.getByRole("button", { name: "Show raw API-call arrows" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(connectionLabel(page)).toHaveText("calls · 1 request");
  await expect(callArrows(page)).toHaveCount(1);
  await expect(page.locator("g[data-flow-arrow][data-arrow-kind='hand-over']")).toHaveCount(1);
  await expect(page.locator("[data-call-folds-summary]")).toHaveText("1 API call request is drawn as the approved Connection that cites it.");
  await page.locator("[data-call-folds-summary]").evaluate((summary) => summary.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: testInfo.outputPath("folded-desktop.png") });

  // The folded request is reachable from the Connection, with its request and route.
  const item = page.locator("[data-connections-drawn] > li").first();
  const folded = item.locator("[data-folded-calls]");
  await folded.locator("summary").click();
  await expect(folded.locator(":scope > ul > li")).toHaveCount(1);
  await expect(folded.locator("li").first()).toContainText("src/login.ts:1");
  await expect(folded.locator("li").first()).toContainText("src/app/api/session/route.ts:1");
  // Every call is still listed whole, saying which of its requests the Connection is drawn for.
  const listed = page.locator("[data-calls] > li").first();
  await expect(listed).toHaveAttribute("data-call-folded", "1");
  await expect(listed).toContainText("src/login.ts:1");
  await expect(listed).toContainText("src/login.ts:2");
  expect(await blockingViolations(page)).toEqual([]);
  await item.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("folded-evidence-desktop.png") });

  // Raw: the call is drawn whole beside the Connection, which reads its verb alone.
  await showRaw(page);
  // The switch swaps its colours at once: there is no frame between them for a reader, or axe, to see (COD-314).
  expect(await toggle.evaluate((el) => getComputedStyle(el).transitionDuration.split(",").every((d) => parseFloat(d) === 0))).toBe(true);
  await expect(connectionLabel(page)).toHaveText("calls");
  await expect(callArrows(page)).toHaveCount(1);
  await expect(page.locator("[data-call-folds]")).toHaveAttribute("data-call-folds", "raw");
  // And what is read under the map says so: no request is said to be drawn as the Connection.
  await expect(page.locator("[data-call-folds-summary]")).toHaveText(
    "The original API-call arrows are drawn, one for each pair of Features, beside the Connections.",
  );
  await expect(listed).toHaveAttribute("aria-label", /1 of its 2 requests is cited by an approved Connection; all are drawn on this map as this arrow.$/);
  await expect(folded.locator("summary")).toHaveText("Cites 1 API call request, drawn on this map as its call's arrow");
  expect(await blockingViolations(page)).toEqual([]);
  await listed.evaluate((call) => call.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: testInfo.outputPath("raw-evidence-desktop.png") });
  await page.locator("[data-call-folds-summary]").evaluate((summary) => summary.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: testInfo.outputPath("raw-desktop.png") });

  // Selecting a Feature keeps the raw arrows, and lights the call, the Connection and the Hand-over through it.
  await page.locator("[data-feature-box]").first().click();
  await expect(page.locator("[data-selected-feature]")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("g[data-flow-arrow][data-emphasis='lit']")).toHaveCount(3);

  // Narrow: the switch and its summary wrap above the map.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/w/${encodeURIComponent(workspaceId)}/map`);
  const narrow = page.getByRole("button", { name: "Show raw API-call arrows" });
  await expect(narrow).toBeVisible();
  await narrow.evaluate((button) => button.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: testInfo.outputPath("folded-narrow.png") });

  // Reading the map, folded or raw, wrote nothing to any map.
  expect(await stored()).toEqual(before);
});
