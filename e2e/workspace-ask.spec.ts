import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page, type Route } from "@playwright/test";
import { blockingViolations, buttonsSettled } from "./helpers";

/**
 * Journey: Workspace Ask in the Workspace shell (COD-305). The panel over
 * the Feature map and the full page at `/w/<id>/ask` share one conversation
 * per explicit scope: every member by default, or a checked subset. A
 * Feature picked on the map is context, never a narrower scope, and an
 * answer cites Pages of other members by project.
 *
 * The suite's server reads the machine's registry, so this spec registers
 * scratch checkouts — two with a Project id and a Feature map, one without a
 * Project id, which Ask cannot search, a copy holding the first one's Project
 * id, and nine more with long names — and four Workspaces: one over the first
 * three, one whose only member is then unregistered, one over the first
 * checkout and its copy, and one of twelve members. A real Agent is never
 * asked: `/api/agents` offers one API Agent, and `/api/ask` is answered by the
 * test with the members' real ids, as the route would. The journey for a
 * changed Workspace lets its follow-up through to the real route, which
 * refuses it before any Agent. Everything is removed when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let workspaceId: string;
let emptyId: string;
let twinId: string;
let fullId: string;
const paths: string[] = [];
type Key = "web" | "api" | "docs";
/** Each checkout's path, Project id and name, by its short name. */
const checkouts: Record<
  Key | "twin",
  { path: string; projectId: string | null; name: string; identity: string; token: string }
> = {} as never;

/**
 * The opaque token of a checkout, as the route grounds a citation with it
 * (`checkoutToken`): the Project id and the file identities of the source and
 * wiki directories. A faked answer needs the real one, since following a chip
 * compares it with the checkout the member is now.
 */
async function checkoutToken(projectId: string | null, path: string): Promise<string> {
  const identity = async (dir: string) => {
    const { dev, ino } = await stat(await realpath(dir), { bigint: true });
    return [String(dev), String(ino)];
  };
  const [source, wiki] = await Promise.all([identity(path), identity(join(path, ".codewiki"))]);
  return createHash("sha256").update(JSON.stringify([projectId ?? "", ...source, ...wiki])).digest("hex");
}

const NAME = "E2E ask";
const EMPTY = "E2E ask unreachable";
const TWIN = "E2E ask twin";
const FULL = "E2E ask full";
const FEATURE = { id: "01M9AK0000000000000000000A", name: "Check out" };
const PAGE_ID = "01M9AK000000000000000000PG";
const LONG_PATH = `src/${"a-very-long-directory-name/".repeat(30)}invoice.ts`;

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

const write = (method: "post" | "delete" | "patch", url: string, data: object) =>
  api[method](url, { data, headers: { Origin: origin } });

async function checkout(name: string, { id, map, policy }: { id: boolean; map?: string; policy?: string }): Promise<string> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  // A copy of another checkout's wiki policy: the same Project id in a second checkout.
  if (policy) await writeFile(join(path, ".codewiki", "policy.json"), policy);
  expect((await write("post", "/api/projects", { path, name })).ok()).toBe(true);
  paths.push(path);
  if (id) expect((await write("post", "/api/projects/id", { path })).ok()).toBe(true);
  if (map) await writeFile(join(path, ".codewiki", "feature-map.json"), featureMap(map, FEATURE.id, FEATURE.name));
  return path;
}

async function workspace(name: string, members: string[], folder: string): Promise<{ id: string; members: string[] }> {
  const created = await write("post", "/api/workspaces", { name, members, location: join(scratch, folder) });
  expect(created.ok()).toBe(true);
  return (await created.json()) as { id: string; members: string[] };
}

/** The opaque member id Workspace Ask reports (`askMemberId`). */
const memberId = (workspace: string, identity: string) =>
  createHash("sha256").update(JSON.stringify([workspace, identity])).digest("hex");

const bind = (projectId: string, path: string) => write("post", "/api/projects/binding", { projectId, path });

/** A real Page at the id every faked answer cites, whose text says which checkout it is in. */
async function billingPage(path: string, owner: string) {
  await writeFile(
    join(path, ".codewiki", "billing.mdx"),
    [
      "---",
      `id: ${PAGE_ID}`,
      "title: Billing",
      "type: flow",
      "generated_at_sha: 0000000000000000000000000000000000000000",
      "references: []",
      "---",
      "",
      `Billing is read from ${owner}.`,
      "",
    ].join("\n"),
  );
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  // The same fixture spans several browser journeys. Its next read or write
  // can otherwise reuse a socket the dev server is closing after an idle gap.
  api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Connection: "close" } });
  scratch = await mkdtemp(join(tmpdir(), "cw-ask-"));
  const web = await checkout("ask-web", { id: true, map: "01M9AK00000000000000000M0A" });
  const shop = await checkout("ask-api", { id: true });
  const docs = await checkout("ask-docs", { id: false });
  const gone = await checkout("ask-gone", { id: true });
  const twin = await checkout("ask-twin", { id: false, policy: await readFile(join(web, ".codewiki", "policy.json"), "utf8") });
  await billingPage(web, "ask-web");
  await billingPage(shop, "ask-api");
  await billingPage(twin, "ask-twin");
  const extras: string[] = [];
  for (let i = 1; i <= 9; i++) extras.push(await checkout(`ask-extra-${i}-${"with-a-long-unbroken-name".repeat(3)}`, { id: false }));

  const main = await workspace(NAME, [web, shop, docs], "ws");
  workspaceId = main.id;
  emptyId = (await workspace(EMPTY, [gone], "ws2")).id;
  // Its one member leaves the registry: the Workspace remains, with nothing Ask can search.
  expect((await write("delete", "/api/projects", { path: gone })).ok()).toBe(true);
  paths.splice(paths.indexOf(gone), 1);
  twinId = (await workspace(TWIN, [web, twin], "ws3")).id;
  fullId = (await workspace(FULL, [web, shop, docs, ...extras], "ws4")).id;

  const registry = (await (await api.get("/api/projects")).json()) as {
    projects: { path: string; projectId: string | null; canonicalPath?: string }[];
  };
  for (const [key, path] of [["web", web], ["api", shop], ["docs", docs], ["twin", twin]] as const) {
    const project = registry.projects.find((p) => p.path === path)!;
    checkouts[key] = {
      path,
      projectId: project.projectId,
      name: `ask-${key}`,
      identity: project.canonicalPath!,
      token: await checkoutToken(project.projectId, path),
    };
  }
  expect(checkouts.twin.projectId).toBe(checkouts.web.projectId);
  // Two checkouts hold the id: it opens the one it is bound to.
  expect((await bind(checkouts.web.projectId!, web)).ok()).toBe(true);
  expect(main.members).toContain(checkouts.web.identity);
});

test.afterAll(async () => {
  for (const id of [workspaceId, emptyId, twinId, fullId]) if (id) await write("delete", "/api/workspaces", { id });
  for (const path of paths) await write("delete", "/api/projects", { path });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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
  scope: { kind: string; workspaceId: string; projectIds?: string[]; authority?: string };
  context?: { projectId: string; featureId?: string; label?: string };
  transcript: { question: string }[];
};

/** One member as a faked turn reports it. */
type Row = {
  memberId: string;
  projectId: string | null;
  name: string;
  searched: boolean;
  gaps?: string[];
  /** The token of the checkout its Pages are read from. */
  checkout?: string;
};

/** The main Workspace's members, in its order. */
function mainRows(): Row[] {
  return (["web", "api", "docs"] as const).map((key) => ({
    memberId: memberId(workspaceId, checkouts[key].identity),
    projectId: checkouts[key].projectId,
    name: checkouts[key].name,
    searched: checkouts[key].projectId !== null,
    checkout: checkouts[key].token,
    ...(checkouts[key].projectId === null && { gaps: ["project-id-unavailable"] }),
  }));
}

/** A route answer citing one "Billing" Page in every searched member, as `/api/ask` shapes it. */
function answerFor(body: AskBody, rows: Row[], authority = "f".repeat(64)) {
  const selected = body.scope.projectIds;
  const inScope = rows.filter((row) => !selected || (row.projectId !== null && selected.includes(row.projectId)));
  const pages = inScope
    .filter((row) => row.searched)
    .map((row) => ({
      projectId: row.projectId!,
      pageId: PAGE_ID,
      memberId: row.memberId,
      checkout: row.checkout ?? "0".repeat(64),
      slug: "billing",
      // One title in two members: the answer must tell them apart.
      title: "Billing",
      url: `/p/${row.projectId}/wiki/billing--${PAGE_ID}`,
    }));
  const path = body.question.includes("path");
  return {
    status: "answered",
    scope: body.scope,
    authority,
    agent: { id: "deepseek", model: null, effort: null },
    answer: path ? `It is written in ${LONG_PATH}, see \`${LONG_PATH}\`.` : `Answer to: ${body.question}`,
    pages,
    quotes: pages.slice(-1).map((page) => ({ page, quote: "Invoices are sent nightly.", verified: true })),
    coverage: {
      members: inScope.map((row) => ({
        memberId: row.memberId,
        projectId: row.projectId,
        name: row.name,
        search: row.searched ? "matched" : "unavailable",
        gaps: row.gaps ?? [],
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
      partial: inScope.some((row) => !row.searched),
    },
  };
}

/**
 * Every Ask request, a way to hold the next answers until the test releases
 * them, and, for the requests `passThrough` picks, the real route instead of a fake.
 */
async function fakeAsk(
  page: Page,
  {
    rows = mainRows,
    authority,
    passThrough = () => false,
  }: { rows?: () => Row[]; authority?: string; passThrough?: (body: AskBody, index: number) => boolean } = {},
) {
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
    if (passThrough(body, asked.length - 1)) return route.continue();
    if (hold) await hold;
    // A request the page stopped has no one to answer.
    await route.fulfill({ json: answerFor(body, rows(), authority ?? body.scope.authority) }).catch(() => {});
  });
  return held;
}

const askUrl = (id = workspaceId) => `/w/${encodeURIComponent(id)}/ask`;
const mapUrl = (place = "") => `/w/${encodeURIComponent(workspaceId)}/map${place}`;
const panel = (page: Page, name = NAME) => page.getByRole("region", { name: `Ask ${name}` });
const question = (page: Page) => page.getByRole("textbox", { name: "Question" });

/** A citation leads to the Workspace's citation step for its own member, Project id and Page address. */
async function expectCitation(link: Locator, workspace: string, key: Key | "twin", owner = memberId(workspace, checkouts[key].identity)) {
  const href = (await link.getAttribute("href"))!;
  const url = new URL(href, origin);
  expect(url.pathname).toBe(`${askUrl(workspace)}/open`);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    m: owner,
    p: checkouts[key].projectId,
    to: `/p/${checkouts[key].projectId}/wiki/billing--${PAGE_ID}`,
    c: checkouts[key].token,
  });
}

async function transitionsDone(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))));
}

/** No sideways scroll in the document, nor inside `region` at the viewport it is drawn in. */
async function fitsSideways(page: Page, region: Locator, what: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${what}: document`).toBeLessThanOrEqual(0);
  expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth), `${what}: region`).toBeLessThanOrEqual(1);
  const box = (await region.boundingBox())!;
  expect(box.x + box.width, `${what}: within the viewport`).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function shot(page: Page, name: string) {
  if (!process.env.CODEWIKI_SHOTS) return;
  await transitionsDone(page);
  // Checkout and save-location paths are this machine's: masked in every shot.
  // An answer's inline code is the fixture's own text, and stays readable.
  await page.screenshot({
    path: `screenshots/${name}.png`,
    mask: [page.locator("main .font-mono:not(code)").filter({ hasText: /[/\\]/ })],
  });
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
  await page.goto(mapUrl(`?m=${checkouts.web.projectId}&f=${FEATURE.id}`));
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
  // Every member, and the checkouts the shell read them under, frozen with the first question.
  expect(ask.asked[0]!.scope).toEqual({ kind: "workspace", workspaceId, authority: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(ask.asked[0]!.context).toMatchObject({ projectId: checkouts.web.projectId, featureId: FEATURE.id });

  // The same title in two members: each chip names its project and leads to that member's own Page.
  await expectCitation(panel(page).getByRole("link", { name: "Billing · ask-web" }), workspaceId, "web");
  await expectCitation(panel(page).getByRole("link", { name: "Billing · ask-api" }), workspaceId, "api");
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
    ["First?", [checkouts.api.projectId]],
    ["Second?", [checkouts.api.projectId]],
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
  await expectCitation(rail.getByRole("region", { name: "Cited in ask-web" }).getByRole("link"), workspaceId, "web");
  await expectCitation(rail.getByRole("region", { name: "Cited in ask-api" }).getByRole("link"), workspaceId, "api");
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
  await expect(question(page)).toHaveValue("");
  ask.release();
  await page.waitForTimeout(500);
  await expect(thread).not.toContainText("Only these?");
  await page.getByRole("radio", { name: "Only the projects checked below" }).check();
  await expect(thread).not.toContainText("Answer to: Only these?");
  await expect(question(page)).toHaveValue("Only these?");
});

test("a follow-up after another tab changes the members is refused by the server before any Agent, and asks again without the old turns (COD-305 review)", async ({ page }) => {
  // What the real route reads these members and checkouts under, without an Agent: a CLI Agent is refused after they are read.
  const probe = await write("post", "/api/ask", { question: "Billing?", scope: { kind: "workspace", workspaceId }, agentId: "claude" });
  const { authority } = (await probe.json()) as { authority: string };
  expect(authority).toMatch(/^[0-9a-f]{64}$/);
  await fakeAgents(page);
  // The first answer is faked under the real authority; every later turn goes to the real route.
  const ask = await fakeAsk(page, { authority, passThrough: (_body, index) => index > 0 });
  await page.goto(askUrl());
  await buttonsSettled(page);
  const thread = page.getByRole("region", { name: "Conversation" });
  await question(page).fill("Billing with A and B?");
  await question(page).press("Enter");
  await expect(thread).toContainText("Answer to: Billing with A and B?");

  try {
    // Another tab takes ask-docs out of the Workspace; this tab still shows the old members.
    expect((await write("patch", "/api/workspaces", { id: workspaceId, members: [checkouts.web.path, checkouts.api.path] })).ok()).toBe(true);
    const refused = page.waitForResponse((response) => response.url().endsWith("/api/ask"));
    await question(page).fill("Billing follow-up?");
    await question(page).press("Enter");
    expect(await (await refused).json()).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(ask.asked[1]).toMatchObject({ scope: { authority }, transcript: [{ question: "Billing with A and B?" }] });

    // The members are read again: a new conversation, the question back in the field, nothing old sent.
    await expect(page.locator("[data-ask-scope-changed]")).toBeVisible();
    await expect(question(page)).toHaveValue("");
    await page.getByRole("button", { name: "Restore previous question" }).click();
    await expect(question(page)).toHaveValue("Billing follow-up?");
    await expect(page.locator("[data-ask-scope]")).not.toContainText("cannot be searched");
    await shot(page, "desktop-19-workspace-ask-scope-changed-light");
    const retried = page.waitForResponse((response) => response.url().endsWith("/api/ask"));
    await question(page).press("Enter");
    expect(await (await retried).json()).not.toMatchObject({ reason: "scope-changed" });
    expect(ask.asked[2]!.transcript).toEqual([]);
    // The retry carries the roster read again, not the authority the conversation began under.
    expect(ask.asked[2]!.scope.authority).toMatch(/^[0-9a-f]{64}$/);
    expect(ask.asked[2]!.scope.authority).not.toBe(authority);
  } finally {
    await write("patch", "/api/workspaces", { id: workspaceId, members: [checkouts.web.path, checkouts.api.path, checkouts.docs.path] });
  }
});

test("a citation of a Project id two checkouts share names and opens its own member only, even after the id is rebound (COD-305 review)", async ({ page }) => {
  const web = memberId(twinId, checkouts.web.identity);
  const twin = memberId(twinId, checkouts.twin.identity);
  await fakeAgents(page);
  await fakeAsk(page, {
    // The copy's row comes last: a label read by Project id alone would name it.
    rows: () => [
      { memberId: web, projectId: checkouts.web.projectId, name: "ask-web", searched: true, checkout: checkouts.web.token },
      { memberId: twin, projectId: checkouts.web.projectId, name: "ask-twin", searched: false, gaps: ["opens-elsewhere"] },
    ],
  });
  await page.goto(askUrl(twinId));
  await buttonsSettled(page);
  await question(page).fill("Billing?");
  await question(page).press("Enter");
  const thread = page.getByRole("region", { name: "Conversation" });
  const chip = thread.getByRole("link", { name: "Billing · ask-web" });
  await expect(chip).toBeVisible();
  await expect(thread).not.toContainText("Billing · ask-twin");
  await expectCitation(chip, twinId, "web", web);

  // Followed while the id opens ask-web: the Page's own address. The link is
  // kept: a reload of the Ask page would start the conversation afresh.
  const href = (await chip.getAttribute("href"))!;
  await chip.click();
  await expect(page).toHaveURL(new RegExp(`/p/${checkouts.web.projectId}/wiki/billing--${PAGE_ID}\\?checkout=[0-9a-f]{64}$`));
  await expect(page.locator("main")).toContainText("Billing is read from ask-web.");
  try {
    // The citation step checks ask-web and redirects; the id is rebound before the redirect is followed.
    const step = await api.get(href, { maxRedirects: 0 });
    expect(step.status()).toBe(307);
    const location = step.headers()["location"]!;
    expect(location).toMatch(/\?checkout=[0-9a-f]{64}$/);
    expect(location).not.toContain(encodeURIComponent(checkouts.web.path));
    expect((await bind(checkouts.web.projectId!, checkouts.twin.path)).ok()).toBe(true);
    await page.goto(location);
    await expect(page.getByRole("heading", { level: 1, name: "This cited Page is not opened" })).toBeVisible();
    await expect(page.locator("main")).not.toContainText("Billing is read from ask-twin.");
    await expect(page).toHaveTitle(/Not opened/);
    expect(await blockingViolations(page)).toEqual([]);
    await shot(page, "desktop-19-workspace-ask-citation-refused-at-page-light");
    // Without the token the reader serves the id as it always has: the copy, now bound.
    await page.goto(`/p/${checkouts.web.projectId}/wiki/billing--${PAGE_ID}`);
    await expect(page.locator("main")).toContainText("Billing is read from ask-twin.");
    // The link the conversation drew before the rebinding, followed now.
    await page.goto(href);
    await expect(page.getByRole("heading", { level: 1, name: "This cited Page is not opened" })).toBeVisible();
    await expect(page.locator("[data-ask-citation-refused]")).toContainText("would open another checkout");
    expect(new URL(page.url()).pathname).toBe(`${askUrl(twinId)}/open`);
    // Still the Workspace's Ask screen: no project's search or writes in its header.
    await expect(page.getByRole("navigation", { name: "Workspace sections" }).getByRole("link", { name: "Ask" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.locator("header").getByText("New page")).toHaveCount(0);
    expect(await blockingViolations(page)).toEqual([]);
    await shot(page, "desktop-19-workspace-ask-citation-refused-light");
  } finally {
    await bind(checkouts.web.projectId!, checkouts.web.path);
  }
});

test("a stale tab's first question after a shared Project id is rebound is refused by the server before any Agent (COD-305 re-review)", async ({ page }) => {
  await fakeAgents(page);
  // Every turn goes to the real route: the refusal comes before retrieval and any Agent.
  const ask = await fakeAsk(page, { passThrough: () => true });
  await page.goto(askUrl(twinId));
  await buttonsSettled(page);
  await page.getByRole("button", { name: /change the projects searched/ }).click();
  await page.getByRole("radio", { name: "Only the projects checked below" }).check();
  await expect(page.getByRole("checkbox", { name: "ask-web" })).toBeChecked();
  try {
    // Another tab rebinds the shared id to the copy; this tab still shows ask-web checked.
    expect((await bind(checkouts.web.projectId!, checkouts.twin.path)).ok()).toBe(true);
    const refused = page.waitForResponse((response) => response.url().endsWith("/api/ask"));
    await question(page).fill("Billing?");
    await question(page).press("Enter");
    expect(await (await refused).json()).toMatchObject({ status: "failed", reason: "scope-changed" });
    // The first question froze the roster the tab showed.
    expect(ask.asked[0]!.scope).toMatchObject({ projectIds: [checkouts.web.projectId], authority: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(ask.asked[0]!.transcript).toEqual([]);
    await expect(page.locator("[data-ask-scope-changed]")).toBeVisible();
    await expect(question(page)).toHaveValue("");
    await page.getByRole("button", { name: "Restore previous question" }).click();
    await expect(question(page)).toHaveValue("Billing?");
    await expect(page.getByRole("region", { name: "Conversation" })).not.toContainText("ask-twin");
  } finally {
    await bind(checkouts.web.projectId!, checkouts.web.path);
  }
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
  await question(page).fill("Draft before setup");
  await question(page).press("Enter");
  await expect(page.getByRole("button", { name: "Send question" })).toBeDisabled();
  await bothThemes(page, "desktop-19-workspace-ask-unsupported-agent");
  await page.getByRole("button", { name: /change the projects searched/ }).click();
  await page.getByRole("radio", { name: "Only the projects checked below" }).check();
  await page.getByRole("checkbox", { name: "ask-web" }).uncheck();
  await expect(question(page)).toHaveValue("");
  await question(page).fill("Draft for the API team");
  await note.getByRole("link", { name: "Open Model setup" }).click();
  await expect(page).toHaveURL(/\/models\?returnTo=/);
  await page.getByRole("link", { name: "Return to task" }).click();
  await expect(page.getByRole("button", { name: /change the projects searched/ })).toHaveText(/ask-api/);
  await expect(question(page)).toHaveValue("Draft for the API team");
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

test("the panel and the page fit a phone in both themes, long paths in answers included", async ({ page }) => {
  await fakeAgents(page);
  await fakeAsk(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(askUrl());
  await buttonsSettled(page);
  await question(page).fill("Which path, with an_unbroken_token_that_never_ends_here_at_all?");
  await question(page).press("Enter");
  const thread = page.getByRole("region", { name: "Conversation" });
  await expect(thread).toContainText("Billing · ask-api");
  await expect(thread.locator("code").first()).toHaveText(LONG_PATH);
  // The transcript scroller itself, not only the page around it.
  await fitsSideways(page, thread, "Ask page thread");
  await bothThemes(page, "mobile-19-workspace-ask-page");

  await page.goto(mapUrl(`?m=${checkouts.web.projectId}&f=${FEATURE.id}`));
  await buttonsSettled(page);
  await page.getByRole("complementary", { name: FEATURE.name }).getByRole("button", { name: "Ask about this" }).click();
  await question(page).fill("Narrow path?");
  await question(page).press("Enter");
  await expect(panel(page).locator("code").first()).toHaveText(LONG_PATH);
  await fitsSideways(page, panel(page), "Ask panel");
  await fitsSideways(page, panel(page).locator("[data-ask-thread]"), "Ask panel thread");
  await bothThemes(page, "mobile-19-workspace-ask-overlay", "[data-workspace-ask-panel]");
});

test("with twelve members, the scope picker scrolls on its own and keeps the question field on a phone (COD-305 review)", async ({ page }) => {
  await fakeAgents(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/w/${encodeURIComponent(fullId)}/search`);
  await buttonsSettled(page);
  await page.getByRole("button", { name: "Ask this Workspace" }).click();
  const box = panel(page, FULL);
  await box.getByRole("button", { name: /change the projects searched/ }).click();
  await box.getByRole("radio", { name: "Only the projects checked below" }).check();
  await expect(box.locator("[data-ask-scope]")).toContainText("10 projects cannot be searched");

  const list = box.locator("[data-ask-scope-members]");
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // The field and Send stay on screen, inside the panel.
  await expect(question(page)).toBeInViewport();
  const field = (await question(page).boundingBox())!;
  const frame = (await box.boundingBox())!;
  expect(field.y + field.height).toBeLessThanOrEqual(Math.min(frame.y + frame.height, 844));
  // And the last member is reached by scrolling the list.
  const last = list.getByRole("checkbox").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await fitsSideways(page, box, "Ask panel with twelve members");
  await bothThemes(page, "mobile-19-workspace-ask-twelve-members", "[data-workspace-ask-panel]");
});

test("Project Ask stays the project's and offers its Workspace only as an explicit choice", async ({ page }) => {
  await page.goto(`/p/${checkouts.api.projectId}/wiki/ask`);
  await expect(page.getByRole("heading", { level: 1, name: "Ask" })).toBeVisible();
  const choice = page.getByRole("navigation", { name: "Ask across a Workspace" });
  await expect(choice).toContainText("Scope: this project.");
  // ask-api is in two Workspaces: each is offered, neither chosen for the reader.
  await expect(choice.getByRole("link", { name: `Ask across ${NAME}`, exact: true })).toHaveAttribute("href", askUrl());
  await expect(choice.getByRole("link", { name: `Ask across ${FULL}`, exact: true })).toHaveAttribute("href", askUrl(fullId));
});

// Last: it puts another checkout in ask-api's place.
test("the original chip is refused after another checkout takes the member's place at its path (COD-305 third review)", async ({ page }) => {
  await fakeAgents(page);
  await fakeAsk(page);
  await page.goto(askUrl());
  await buttonsSettled(page);
  await question(page).fill("Billing?");
  await question(page).press("Enter");
  const chip = page.getByRole("region", { name: "Conversation" }).getByRole("link", { name: "Billing · ask-api" });
  await expectCitation(chip, workspaceId, "api");
  const href = (await chip.getAttribute("href"))!;
  await chip.click();
  await expect(page.locator("main")).toContainText("Billing is read from ask-api.");

  // ask-api is removed, and a copy with its Project id and Page id registered at its former path.
  const { path, projectId } = checkouts.api;
  expect((await write("delete", "/api/projects", { path })).ok()).toBe(true);
  const policy = await readFile(join(path, ".codewiki", "policy.json"), "utf8");
  await expect(async () => rename(path, `${path}-before`)).toPass({ timeout: 10_000 });
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), `{ "name": "ask-api" }\n`);
  await writeFile(join(path, ".codewiki", "policy.json"), policy);
  await billingPage(path, "the replacement at ask-api's path");
  expect((await write("post", "/api/projects", { path, name: "ask-api" })).ok()).toBe(true);
  // The same Project id now opens the copy, at the same path, so the same member id names it.
  await page.goto(`/p/${projectId}/wiki/billing--${PAGE_ID}`);
  await expect(page.locator("main")).toContainText("Billing is read from the replacement at ask-api's path.");

  // The chip drawn before is followed now: refused, and the copy's Page is not shown under the old answer.
  await page.goto(href);
  await expect(page.getByRole("heading", { level: 1, name: "This cited Page is not opened" })).toBeVisible();
  await expect(page.locator("[data-ask-citation-refused]")).toContainText("another checkout or wiki than the one this answer read");
  await expect(page.locator("main")).not.toContainText("Billing is read from the replacement");
});
