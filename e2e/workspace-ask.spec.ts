import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { blockingViolations, buttonsSettled } from "./helpers";

/**
 * Journey: Workspace Ask in the Workspace shell (COD-305). The panel over
 * the Feature map and the full page at `/w/<id>/ask` share one conversation
 * per explicit scope: every member by default, or a checked subset. A
 * Feature picked on the map is context, never a narrower scope, and an
 * answer cites Pages of other members by project.
 *
 * The suite's server reads the machine's registry, so this spec registers
 * three scratch checkouts — two with a Project id and a Feature map, one
 * without a Project id, which Ask cannot search — and two Workspaces: one
 * over all three, one whose only member is then unregistered. A real Agent
 * is never asked: `/api/agents` offers one API Agent, and `/api/ask` is
 * answered by the test with the members' real ids, as the route would.
 * Everything is removed when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let workspaceId: string;
let emptyId: string;
const paths: string[] = [];
/** Project id, member id and name of each checkout, by its short name. */
const members: Record<"web" | "api" | "docs", { projectId: string | null; memberId: string; name: string }> = {} as never;

const NAME = "E2E ask";
const EMPTY = "E2E ask unreachable";
const FEATURE = { id: "01M9AK0000000000000000000A", name: "Check out" };
const PAGE_ID = "01M9AK000000000000000000PG";

function featureMap(mapId: string, featureId: string, name: string) {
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
        evidence: [{ reference: { kind: "file", path: "package.json" }, capture: { state: "uncaptured" } }],
        pages: [],
        stateCharts: { applicability: "not-applicable", reason: "One step." },
      },
    ],
    retiredFeatures: [],
  });
}

const write = (method: "post" | "delete", url: string, data: object) => api[method](url, { data, headers: { Origin: origin } });

async function checkout(name: string, { id, map }: { id: boolean; map?: string }): Promise<string> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  expect((await write("post", "/api/projects", { path, name })).ok()).toBe(true);
  paths.push(path);
  if (id) expect((await write("post", "/api/projects/id", { path })).ok()).toBe(true);
  if (map) await writeFile(join(path, ".codewiki", "feature-map.json"), featureMap(map, FEATURE.id, FEATURE.name));
  return path;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "cw-ask-"));
  const web = await checkout("ask-web", { id: true, map: "01M9AK00000000000000000M0A" });
  const shop = await checkout("ask-api", { id: true });
  const docs = await checkout("ask-docs", { id: false });
  const gone = await checkout("ask-gone", { id: true });

  const created = await write("post", "/api/workspaces", { name: NAME, members: [web, shop, docs], location: join(scratch, "ws") });
  expect(created.ok()).toBe(true);
  const workspace = (await created.json()) as { id: string; members: string[] };
  workspaceId = workspace.id;
  const unreachable = await write("post", "/api/workspaces", { name: EMPTY, members: [gone], location: join(scratch, "ws2") });
  expect(unreachable.ok()).toBe(true);
  emptyId = ((await unreachable.json()) as { id: string }).id;
  // Its one member leaves the registry: the Workspace remains, with nothing Ask can search.
  expect((await write("delete", "/api/projects", { path: gone })).ok()).toBe(true);
  paths.splice(paths.indexOf(gone), 1);

  const registry = (await (await api.get("/api/projects")).json()) as {
    projects: { path: string; projectId: string | null; canonicalPath?: string }[];
  };
  for (const [key, path] of [["web", web], ["api", shop], ["docs", docs]] as const) {
    const project = registry.projects.find((p) => p.path === path)!;
    const identity = workspace.members.find((member) => member === project.canonicalPath)!;
    expect(identity).toBeTruthy();
    members[key] = {
      projectId: project.projectId,
      // The opaque member id Workspace Ask reports (`askMemberId`).
      memberId: createHash("sha256").update(JSON.stringify([workspaceId, identity])).digest("hex"),
      name: `ask-${key}`,
    };
  }
});

test.afterAll(async () => {
  for (const id of [workspaceId, emptyId]) if (id) await write("delete", "/api/workspaces", { id });
  for (const path of paths) await write("delete", "/api/projects", { path });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

async function fakeAgents(page: Page, { api: offerApi = true } = {}) {
  const real = (await (await api.get("/api/agents")).json()) as { agents: { id: string; transport: string; api?: object }[] };
  // Workspace Ask runs only an API Agent: offer one whatever this machine has, or, to show the refusal, only a CLI.
  const agents = real.agents.map((agent) =>
    agent.transport === "api"
      ? { ...agent, available: offerApi, api: { ...agent.api, credentialSource: "environment" } }
      : { ...agent, available: !offerApi },
  );
  await page.route("**/api/agents", (route) => route.fulfill({ json: { agents } }));
}

type AskBody = {
  question: string;
  scope: { kind: string; workspaceId: string; projectIds?: string[] };
  context?: { projectId: string; featureId?: string; label?: string };
  transcript: { question: string }[];
};

/** Every Ask request, and a way to hold the next answers until the test releases them. */
async function fakeAsk(page: Page) {
  const asked: AskBody[] = [];
  let hold: Promise<void> | null = null;
  let release = () => {};
  const held = {
    asked,
    hold() {
      hold = new Promise((resolve) => (release = resolve));
    },
    release() {
      hold = null;
      release();
    },
  };
  await page.route("**/api/ask", async (route: Route) => {
    const body = route.request().postDataJSON() as AskBody;
    asked.push(body);
    if (hold) await hold;
    const selected = body.scope.projectIds;
    const inScope = (["web", "api", "docs"] as const).filter(
      (key) => !selected || (members[key].projectId !== null && selected.includes(members[key].projectId!)),
    );
    const searched = inScope.filter((key) => members[key].projectId !== null);
    const pages = searched.map((key) => ({
      projectId: members[key].projectId!,
      pageId: PAGE_ID,
      slug: "billing",
      // One title in two members: the answer must tell them apart.
      title: "Billing",
      url: `/p/${members[key].projectId}/wiki/billing--${PAGE_ID}`,
    }));
    await route
      .fulfill({
        json: {
          status: "answered",
          scope: body.scope,
          agent: { id: "deepseek", model: null, effort: null },
          answer: `Answer to: ${body.question}`,
          pages,
          quotes: pages.slice(-1).map((page) => ({ page, quote: "Invoices are sent nightly.", verified: true })),
          coverage: {
            members: inScope.map((key) => ({
              memberId: members[key].memberId,
              projectId: members[key].projectId,
              name: members[key].name,
              search: members[key].projectId ? "matched" : "unavailable",
              gaps: members[key].projectId ? [] : ["project-id-unavailable"],
              pagesListed: 1,
              pagesRead: 1,
              matches: 1,
              passagesSent: 1,
              truncated: false,
            })),
            limits: {},
            filesAttempted: 2,
            scanBytesCharged: 0,
            toolCalls: 0,
            evidenceChars: 0,
            requests: 1,
            discardedReferences: 0,
            partial: inScope.includes("docs"),
          },
        },
      })
      // A request the page stopped has no one to answer.
      .catch(() => {});
  });
  return held;
}

const askUrl = (id = workspaceId) => `/w/${encodeURIComponent(id)}/ask`;
const mapUrl = (place = "") => `/w/${encodeURIComponent(workspaceId)}/map${place}`;
const panel = (page: Page) => page.getByRole("region", { name: `Ask ${NAME}` });
const question = (page: Page) => page.getByRole("textbox", { name: "Question" });

async function transitionsDone(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))));
}

/** No sideways scroll in the document, nor inside `region` at the viewport it is drawn in. */
async function fitsSideways(page: Page, region: ReturnType<Page["locator"]>, what: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${what}: document`).toBeLessThanOrEqual(0);
  expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth), `${what}: region`).toBeLessThanOrEqual(1);
  const box = (await region.boundingBox())!;
  expect(box.x + box.width, `${what}: within the viewport`).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function shot(page: Page, name: string) {
  if (!process.env.CODEWIKI_SHOTS) return;
  await transitionsDone(page);
  // Checkout and save-location paths are this machine's: masked in every shot.
  await page.screenshot({ path: `screenshots/${name}.png`, mask: [page.locator("main .font-mono").filter({ hasText: /[/\\]/ })] });
}

/**
 * `buttonsSettled`, less an answer's Copy button: it is shown on hover or
 * focus only, so at rest it never reaches full opacity. Every other button
 * must have finished fading in (COD-314).
 */
async function settled(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].every(
      (button) =>
        button.disabled || button.getAttribute("aria-label") === "Copy answer" || getComputedStyle(button).opacity === "1",
    ),
  );
}

async function bothThemes(page: Page, name: string, scope?: string) {
  await settled(page);
  await transitionsDone(page);
  expect(await blockingViolations(page, scope), `${name} light`).toEqual([]);
  await shot(page, `${name}-light`);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  await transitionsDone(page);
  expect(await blockingViolations(page, scope), `${name} dark`).toEqual([]);
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
});

test("Ask about a Feature on the map keeps every member in scope and cites Pages of one title by project", async ({ page }) => {
  await fakeAgents(page);
  const ask = await fakeAsk(page);
  await page.goto(mapUrl(`?m=${members.web.projectId}&f=${FEATURE.id}`));
  const feature = page.getByRole("complementary", { name: FEATURE.name });
  await expect(feature).toBeVisible();
  await buttonsSettled(page);

  const opener = feature.getByRole("button", { name: "Ask about this" });
  await opener.click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole("heading", { name: `Ask ${NAME}` })).toBeFocused();
  await expect(panel(page).getByRole("button", { name: /All projects/ })).toBeVisible();
  await expect(panel(page).locator("[data-ask-context]")).toContainText(`Feature “${FEATURE.name}” in ask-web`);

  await question(page).fill("Where are invoices sent?");
  await panel(page).getByRole("button", { name: "Send question" }).click();
  await expect(panel(page)).toContainText("Answer to: Where are invoices sent?");
  expect(ask.asked).toHaveLength(1);
  expect(ask.asked[0]!.scope).toEqual({ kind: "workspace", workspaceId });
  expect(ask.asked[0]!.context).toMatchObject({ projectId: members.web.projectId, featureId: FEATURE.id });

  // The same title in two members: each chip names its project and opens that project's own reader.
  const web = panel(page).getByRole("link", { name: "Billing · ask-web" });
  const other = panel(page).getByRole("link", { name: "Billing · ask-api" });
  await expect(web).toHaveAttribute("href", `/p/${members.web.projectId}/wiki/billing--${PAGE_ID}`);
  await expect(other).toHaveAttribute("href", `/p/${members.api.projectId}/wiki/billing--${PAGE_ID}`);
  // The member Ask could not search is named apart from one that matched nothing.
  await expect(panel(page).locator("[data-ask-coverage]")).toContainText("Searched 2 of 3 projects · 1 unavailable");

  await bothThemes(page, "desktop-19-workspace-ask-overlay", "[data-workspace-ask-panel]");

  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(opener).toBeFocused();
});

test("the panel promoted to the page keeps its turns, its subset and a pending turn; a reload starts afresh", async ({ page }) => {
  await fakeAgents(page);
  const ask = await fakeAsk(page);
  await page.goto(mapUrl());
  await buttonsSettled(page);
  await page.getByRole("button", { name: "Ask this Workspace" }).click();
  const scope = panel(page).getByRole("button", { name: /change the projects searched/ });
  await scope.click();
  await panel(page).getByRole("radio", { name: "Only the projects checked below" }).check();
  await panel(page).getByRole("checkbox", { name: "ask-web" }).uncheck();
  await expect(panel(page).getByRole("checkbox", { name: /ask-docs/ })).toBeDisabled();
  await expect(scope).toHaveText(/ask-api/);

  await question(page).fill("First?");
  await question(page).press("Enter");
  await expect(panel(page)).toContainText("Answer to: First?");
  ask.hold();
  await question(page).fill("Second?");
  await question(page).press("Enter");
  await expect(panel(page)).toContainText("Asking the wiki…");

  await panel(page).getByRole("button", { name: "Open as full page" }).click();
  await expect(page).toHaveURL(new RegExp(`${askUrl().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  const thread = page.getByRole("region", { name: "Conversation" });
  await expect(thread).toContainText("Answer to: First?");
  await expect(thread).toContainText("Asking the wiki…");
  await expect(page.getByRole("button", { name: /change the projects searched/ })).toHaveText(/ask-api/);
  await expect(page.getByRole("navigation", { name: "Workspace sections" }).getByRole("link", { name: "Ask" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  ask.release();
  await expect(thread).toContainText("Answer to: Second?");
  await expect(page.getByRole("complementary", { name: "Pages in this conversation" })).toContainText("ask-api");
  await bothThemes(page, "desktop-19-workspace-ask-page");
  expect(ask.asked.map((body) => [body.question, body.scope.projectIds])).toEqual([
    ["First?", [members.api.projectId]],
    ["Second?", [members.api.projectId]],
  ]);
  expect(ask.asked[1]!.transcript.map((turn) => turn.question)).toEqual(["First?"]);

  // Nothing is stored: a reload starts an empty conversation over every member.
  await page.reload();
  await expect(page.getByRole("button", { name: /change the projects searched/ })).toHaveText(/All projects/);
  await expect(page.getByRole("region", { name: "Conversation" })).not.toContainText("First?");
});

test("changing the scope opens that scope's own conversation and stops the turn left behind", async ({ page }) => {
  await fakeAgents(page);
  const ask = await fakeAsk(page);
  await page.goto(askUrl());
  await buttonsSettled(page);
  const thread = page.getByRole("region", { name: "Conversation" });
  await question(page).fill("Everyone?");
  await question(page).press("Enter");
  await expect(thread).toContainText("Answer to: Everyone?");
  // Two Pages of one title, each under its own project, in the thread and in the rail.
  const rail = page.getByRole("complementary", { name: "Pages in this conversation" });
  await expect(rail.getByRole("region", { name: "Cited in ask-web" }).getByRole("link")).toHaveAttribute(
    "href",
    `/p/${members.web.projectId}/wiki/billing--${PAGE_ID}`,
  );
  await expect(rail.getByRole("region", { name: "Cited in ask-api" }).getByRole("link")).toHaveAttribute(
    "href",
    `/p/${members.api.projectId}/wiki/billing--${PAGE_ID}`,
  );
  await bothThemes(page, "desktop-19-workspace-ask-citations");

  await page.getByRole("button", { name: /change the projects searched/ }).click();
  await page.getByRole("radio", { name: "Only the projects checked below" }).check();
  await expect(thread).not.toContainText("Everyone?");
  ask.hold();
  await question(page).fill("Only these?");
  await question(page).press("Enter");
  await expect(thread).toContainText("Asking the wiki…");
  expect(ask.asked[1]!.transcript).toEqual([]);

  // Back to every member: the subset's turn is stopped, and its late answer lands nowhere.
  await page.getByRole("radio", { name: /All projects/ }).check();
  await expect(thread).toContainText("Answer to: Everyone?");
  await expect(question(page)).toHaveValue("Only these?");
  ask.release();
  await page.waitForTimeout(500);
  await expect(thread).not.toContainText("Only these?");
  await page.getByRole("radio", { name: "Only the projects checked below" }).check();
  await expect(thread).not.toContainText("Answer to: Only these?");
});

test("the Ask page names the members it cannot search, and a Workspace with none says what is usable", async ({ page }) => {
  await fakeAgents(page);
  await page.goto(askUrl());
  await expect(page.getByRole("heading", { level: 1, name: "Ask" })).toBeVisible();
  await expect(page.locator("[data-ask-scope]")).toContainText("1 project cannot be searched");
  await page.getByRole("button", { name: /change the projects searched/ }).click();
  await page.getByRole("radio", { name: "Only the projects checked below" }).check();
  const docs = page.getByRole("checkbox", { name: /ask-docs/ });
  await expect(docs).toBeDisabled();
  await page.getByRole("checkbox", { name: "ask-web" }).uncheck();
  await expect(page.getByRole("button", { name: /change the projects searched/ })).toHaveText(/ask-api/);
  await expect(page.locator("[data-ask-scope]")).toContainText("no usable Project id");
  await bothThemes(page, "desktop-19-workspace-ask-scope-subset");

  await page.goto(askUrl(emptyId));
  await expect(page.locator("[data-ask-blocked]")).toContainText("None of this Workspace's projects can be searched");
  await expect(page.locator("[data-ask-blocked]")).toContainText("Not registered on this machine");
  await expect(question(page)).toBeDisabled();
  await bothThemes(page, "desktop-19-workspace-ask-missing-members");
});

test("a CLI Agent is refused before anything is sent, with where to choose an API Agent", async ({ page }) => {
  await fakeAgents(page, { api: false });
  const ask = await fakeAsk(page);
  await page.goto(askUrl());
  const note = page.locator("[data-ask-agent-blocked]");
  await expect(note).toContainText("Workspace Ask needs an API Agent");
  await expect(note.getByRole("link", { name: "Open Model setup" })).toBeVisible();
  await expect(question(page)).toBeDisabled();
  await bothThemes(page, "desktop-19-workspace-ask-unsupported-agent");
  expect(ask.asked).toEqual([]);
});

test("Ask is reached by keyboard: its navigation item, and its own chord apart from Search", async ({ page }) => {
  await fakeAgents(page);
  await page.goto(mapUrl());
  await buttonsSettled(page);
  const nav = page.getByRole("navigation", { name: "Workspace sections" });
  await expect(nav.getByRole("link", { name: "Ask" })).toHaveAttribute("href", askUrl());
  await expect(nav.getByRole("link", { name: "Search" })).toBeVisible();

  await page.keyboard.press("Control+Shift+A");
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole("heading", { name: `Ask ${NAME}` })).toBeFocused();
  await page.getByRole("button", { name: "Close Ask" }).click();
  await expect(panel(page)).toBeHidden();
  // Opened by the chord, it hands focus back to its own button.
  await expect(page.getByRole("button", { name: "Ask this Workspace" })).toBeFocused();
});

test("the panel and the page fit a phone in both themes", async ({ page }) => {
  await fakeAgents(page);
  await fakeAsk(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(askUrl());
  await buttonsSettled(page);
  await question(page).fill("A question that is long enough to wrap, with an_unbroken_token_that_never_ends_here_at_all?");
  await question(page).press("Enter");
  const thread = page.getByRole("region", { name: "Conversation" });
  await expect(thread).toContainText("Billing · ask-api");
  await fitsSideways(page, thread, "Ask page");
  await bothThemes(page, "mobile-19-workspace-ask-page");

  await page.goto(mapUrl(`?m=${members.web.projectId}&f=${FEATURE.id}`));
  await buttonsSettled(page);
  await page.getByRole("complementary", { name: FEATURE.name }).getByRole("button", { name: "Ask about this" }).click();
  await question(page).fill("Narrow?");
  await question(page).press("Enter");
  await expect(panel(page)).toContainText("Answer to: Narrow?");
  await fitsSideways(page, panel(page), "Ask panel");
  await bothThemes(page, "mobile-19-workspace-ask-overlay", "[data-workspace-ask-panel]");
});

test("Project Ask stays the project's and offers its Workspace only as an explicit choice", async ({ page }) => {
  await page.goto(`/p/${members.web.projectId}/wiki/ask`);
  await expect(page.getByRole("heading", { level: 1, name: "Ask" })).toBeVisible();
  const choice = page.getByRole("navigation", { name: "Ask across a Workspace" });
  await expect(choice).toContainText("Scope: this project.");
  await expect(choice.getByRole("link", { name: `Ask across ${NAME}` })).toHaveAttribute("href", askUrl());
});
