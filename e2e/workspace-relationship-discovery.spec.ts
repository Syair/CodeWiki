import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { blockingViolations, projectUrl } from "./helpers";
import { NOW } from "./generation-fixtures";

/**
 * Journey: a person discovers the relationships between a Workspace's members
 * and approves some of them (COD-295). Two scratch checkouts are registered:
 * shop-web's Check out posts to a route shop-api's Fulfil an order serves.
 *
 * A run needs an Agent that can be bounded, an API Agent, so the run endpoint
 * answers with canned snapshots, as the other run specs do, and `/api/agents`
 * offers one. The decision endpoint is faked too: it hands an approval to the
 * app's own Connection write, with the revision the review was shown at, so
 * the persisted entry, its captured evidence and the revision guard are the
 * app's. What is under test is the section: it starts, follows and cancels a
 * run, reviews the proposal, sends exactly the selected candidates once, and
 * writes nothing else. The real approval is covered by
 * `src/lib/wiki/relationship-discovery/run.test.ts`.
 *
 * The suite's server reads the machine's registry, so this spec registers the
 * checkouts and a workspace over them, and removes all three when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let folder: string;
let workspaceId: string;
let web: string;
let shopApi: string;
const paths: string[] = [];

const CHECK_OUT = "01M9RW0000000000000000000A";
const FULFIL = "01M9RW0000000000000000000B";
const TRACK = "01M9RW0000000000000000000C";
const INFERRED = `c_${"1".repeat(64)}`;
const FILE_ONLY = `c_${"2".repeat(64)}`;
const SECOND = `c_${"3".repeat(64)}`;
const PAIR = `e_${"1".repeat(64)}`;

const CHECKOUT_TS = 'export async function placeOrder() {\n  return fetch("/api/orders", { method: "POST" });\n}\n';
const ROUTE_TS = 'export async function POST() {\n  return new Response("ok");\n}\n';

function feature(featureId: string, name: string) {
  return {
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
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=CodeWiki e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd, stdio: "pipe" });

/** Register a scratch checkout with one committed source file, a Project id and a Feature map; its Project id. */
async function checkout(name: string, mapId: string, file: [string, string], features: ReturnType<typeof feature>[]) {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await mkdir(join(path, ...file[0].split("/").slice(0, -1)), { recursive: true });
  await writeFile(join(path, ...file[0].split("/")), file[1]);
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  git(path, "init", "-q", "-b", "main");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  const added = await api.post("/api/projects", { data: { path, name }, headers: { Origin: origin } });
  expect(added.ok()).toBe(true);
  paths.push(path);
  const minted = await api.post("/api/projects/id", { data: { path }, headers: { Origin: origin } });
  expect(minted.ok()).toBe(true);
  const map = {
    schemaVersion: 3, mapId, appScope: "A shop.", checkedScope: [], unknowns: [], featureDomains: [], features, retiredFeatures: [],
  };
  await writeFile(join(path, ".codewiki", "feature-map.json"), JSON.stringify(map));
  return ((await minted.json()) as { projectId: string }).projectId;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-discovery-"));
  web = await checkout("shop-web", "01M9RW00000000000000000M0A", ["src/checkout.ts", CHECKOUT_TS], [feature(CHECK_OUT, "Check out")]);
  shopApi = await checkout("shop-api", "01M9RW00000000000000000M0B", ["app/api/orders/route.ts", ROUTE_TS], [
    feature(FULFIL, "Fulfil an order"),
    feature(TRACK, "Track an order"),
  ]);
  folder = join(scratch, "shop");
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E discovery", members: paths, location: folder },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
});

test.afterAll(async () => {
  await api.delete("/api/workspaces", { data: { id: workspaceId }, headers: { Origin: origin } });
  for (const path of paths) await api.delete("/api/projects", { data: { path }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

/** The Workspace map's bytes, or null while there is no file. */
const mapBytes = async () => {
  const file = join(folder, "workspace-map.json");
  return (await stat(file).catch(() => null)) ? readFile(file, "utf8") : null;
};

const revision = async () =>
  ((await (await api.get(`/api/workspaces/connections?id=${encodeURIComponent(workspaceId)}`)).json()) as { revision: string }).revision;

function end(projectId: string, memberName: string, featureId: string, featureName: string) {
  return { projectId, featureId, memberName, featureName, goal: `Goal of ${featureName}.`, boundary: `Boundary of ${featureName}.` };
}

function evidence(attribution: "symbol" | "file-only") {
  return {
    id: PAIR,
    method: "POST",
    requestPath: "/api/orders",
    routePath: "/api/orders",
    caller: { path: "src/checkout.ts", line: 2, attribution, ...(attribution === "symbol" && { symbol: "placeOrder" }) },
    route: { path: "app/api/orders/route.ts", line: 1, attribution: "symbol", symbol: "POST" },
    preferred: true,
    routeMatch: "exact",
    ownership: "inferred",
    ownershipReason: "A relative request matches routes in just this member.",
    alternativeRoutes: 0,
    competingRoutes: [],
    routingComplete: true,
    previews: {
      caller: '  return fetch("/api/orders", { method: "POST" });',
      route: "export async function POST() {",
      callerTruncated: false,
      routeTruncated: false,
    },
  };
}

/** A proposal row: the inferred one can be approved, the file-only one cannot. */
function row(candidateId: string, to: ReturnType<typeof end>, committable: boolean) {
  return {
    candidateId,
    verb: "calls",
    from: end(web, "shop-web", CHECK_OUT, "Check out"),
    to,
    evidence: [evidence(committable ? "symbol" : "file-only")],
    omittedSamples: committable ? 0 : 2,
    decision: "connection",
    evidenceIds: [PAIR],
    justification: "Check out posts the placed order to the orders route.",
    committable,
    ownershipConfirmed: false,
    reason: committable
      ? "Member not confirmed. Approving asserts that the request reaches this member."
      : "File-only attribution does not establish the Feature at both ends.",
  };
}

function snapshot(phase: string, step: string, proposal: unknown) {
  return {
    id: `relationship-discovery-${runs}`,
    workspaceId,
    phase,
    agent: { id: "deepseek", model: "deepseek-v4-flash", effort: null },
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    step,
    usage: { calls: 1, promptTokens: 2400, outputTokens: 300, requests: 1, estimatedInputTokens: 2400, peakInputTokens: 2400, providerInputTokens: 2380, providerOutputTokens: 290 },
    diagnostics: {
      discovered: 2, lowerBound: true, duplicateApproved: 0, duplicateUnverified: 0, evaluated: 2, validated: 2, unjudged: 0,
      deferredByTokens: 0, deferredByRows: 0, deferredByCalls: 0, remainingUnattempted: 0, samplesOmitted: 2, unresolvedOwnership: 0,
      unresolvedRequests: 1, unmatchedRequests: 0, pairsDeferred: 0, routeComparisons: 2, incompleteRouteShapes: 0,
      incompleteRouteRequests: 0, gaps: [{ kind: "incomplete-scan", member: "shop-api" }], gapsOmitted: 0, budgetStop: null,
      mode: "native",
    },
    proposal,
  };
}

/** What the faked run endpoint holds: the run's state, and the review it finishes with. */
let held: { phase: "running" | "cancelled" | "complete" | "gone"; rows: unknown[]; revision: string } = {
  phase: "gone", rows: [], revision: "none",
};
let runs = 0;
let decisions: Record<string, unknown>[] = [];
let cancels: string[] = [];

function current() {
  if (held.phase === "gone") return null;
  if (held.phase === "complete") return snapshot("complete", "finished", { rows: held.rows, workspaceRevision: held.revision });
  return snapshot(held.phase, held.phase === "running" ? "scanning" : "finished", null);
}

async function fakeRun(route: Route) {
  const request = route.request();
  if (request.method() === "POST") {
    runs += 1;
    held = { ...held, phase: "running" };
    return route.fulfill({ status: 202, json: current() });
  }
  if (request.method() === "DELETE") {
    cancels.push(new URL(request.url()).searchParams.get("runId")!);
    held = { ...held, phase: "cancelled" };
  }
  return route.fulfill({ json: { run: current() } });
}

/** Hand an approval to the app's own Connection write, at the revision the review was shown at. */
async function fakeDecision(route: Route) {
  const body = route.request().postDataJSON() as Record<string, unknown>;
  decisions.push(body);
  if (body.action === "discard") {
    held = { ...held, phase: "gone" };
    return route.fulfill({ json: { discarded: true } });
  }
  const written = await api.post(`/api/workspaces/connections?id=${encodeURIComponent(workspaceId)}`, {
    headers: { Origin: origin },
    data: {
      baseRevision: body.seenWorkspaceRevision,
      connection: {
        from: { kind: "feature", projectId: web, featureId: CHECK_OUT },
        to: { kind: "feature", projectId: shopApi, featureId: FULFIL },
        verb: "calls",
        note: "Check out posts the placed order to the orders route.",
        evidence: [
          { projectId: web, reference: { kind: "symbol", path: "src/checkout.ts", symbol: "placeOrder" } },
          { projectId: shopApi, reference: { kind: "symbol", path: "app/api/orders/route.ts", symbol: "POST" } },
        ],
      },
    },
  });
  const answer = (await written.json()) as { error?: string; revision: string; connections: { connectionId: string }[] };
  if (!written.ok()) return route.fulfill({ status: written.status(), json: { error: answer.error } });
  held = { ...held, phase: "gone" };
  return route.fulfill({
    json: { approved: true, revision: answer.revision, connectionIds: [answer.connections.at(-1)!.connectionId] },
  });
}

async function fakeAgents(page: Page) {
  const real = (await (await api.get("/api/agents")).json()) as { agents: { id: string; transport: string; api?: object }[] };
  // Only an API Agent is asked to decide, so offer one whatever this machine has installed.
  const agents = real.agents.map((agent) =>
    agent.transport === "api"
      ? { ...agent, available: true, api: { ...agent.api, credentialSource: "environment" } }
      : { ...agent, available: false },
  );
  await page.route("**/api/agents", (route) => route.fulfill({ json: { agents } }));
}

test.beforeEach(async ({ page }) => {
  held = { phase: "gone", rows: [], revision: "none" };
  runs = 0;
  decisions = [];
  cancels = [];
  await fakeAgents(page);
  await page.route("**/api/workspaces/relationship-discovery?id=*", fakeRun);
  await page.route("**/api/workspaces/relationship-discovery/decision?id=*", fakeDecision);
});

const fulfil = () => end(shopApi, "shop-api", FULFIL, "Fulfil an order");
const track = () => end(shopApi, "shop-api", TRACK, "Track an order");

async function open(page: Page) {
  await page.goto(await projectUrl(page, `/wiki/workspace/map?w=${encodeURIComponent(workspaceId)}`));
  await expect(page.getByRole("heading", { level: 1, name: "E2E discovery: Feature map" })).toBeVisible();
  return page.getByRole("region", { name: "Relationship discovery" });
}

test("a person starts, cancels and reruns discovery, then approves one candidate", async ({ page }) => {
  const section = await open(page);
  const start = section.getByRole("button", { name: "Discover relationships" });
  await expect(start).toBeEnabled({ timeout: 30_000 });

  await start.click();
  await expect(section.locator("[data-discovery-progress]")).toContainText("Scanning the members' code");
  await section.getByRole("button", { name: "Cancel" }).click();
  await expect(section.getByText("Discovery was cancelled. Nothing was written.")).toBeVisible();
  expect(cancels).toEqual(["relationship-discovery-1"]);
  expect(await mapBytes()).toBeNull();

  // The second run finishes while the person is away; a reload reattaches to its review.
  await start.click();
  await expect(section.locator("[data-discovery-progress]")).toBeVisible();
  held = { phase: "complete", revision: "none", rows: [row(INFERRED, fulfil(), true), row(FILE_ONLY, track(), false)] };
  await page.reload();
  const review = section.locator("[data-discovery-review]");
  await expect(review).toBeVisible();

  const rows = review.locator("[data-discovery-row]");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator("[data-member-unconfirmed]")).toContainText("approving states that it reaches shop-api");
  await expect(rows.nth(1)).toHaveAttribute("data-committable", "false");
  await expect(rows.nth(1).getByRole("checkbox")).toHaveCount(0);
  await expect(rows.nth(1).locator("[data-disabled-reason]")).toContainText("File-only attribution");
  // The member the scan could not finish is named, and its totals read as lower bounds.
  await expect(review.locator("[data-discovery-gap-kind='incomplete-scan']")).toContainText("shop-api was not fully scanned");
  await expect(review.locator("[data-discovery-lower-bound]")).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);

  if (process.env.CODEWIKI_SHOTS) {
    // Tall enough for the whole review: the map scrolls inside its own region, which crops a shot to the viewport.
    await page.setViewportSize({ width: 1280, height: 1400 });
    await review.screenshot({ path: "screenshots/desktop-21-relationship-discovery.png" });
    await page.setViewportSize({ width: 390, height: 2600 });
    await review.screenshot({ path: "screenshots/mobile-21-relationship-discovery.png" });
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  // Keyboard only: select the one candidate that can be approved, and confirm.
  await rows.nth(0).getByRole("checkbox").focus();
  await page.keyboard.press("Space");
  const approve = review.getByRole("button", { name: "Approve selected (1)" });
  await approve.focus();
  await page.keyboard.press("Enter");
  const dialog = review.getByRole("alertdialog", { name: "Approve 1 Connection?" });
  await expect(dialog).toContainText("Member not confirmed: approving states that this request reaches shop-api.");
  expect(await blockingViolations(page)).toEqual([]);
  expect(decisions).toEqual([]);
  expect(await mapBytes()).toBeNull();

  await expect(dialog.getByRole("button", { name: "Approve 1 Connection" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(section.locator("[data-discovery-outcome='approved']")).toContainText("1 Connection added to the Workspace map.");
  expect(decisions).toEqual([{ action: "approve", runId: "relationship-discovery-2", seenWorkspaceRevision: "none", candidateIds: [INFERRED] }]);

  const saved = JSON.parse((await mapBytes())!) as { connections: { verb: string; unverified?: true; evidence: { capture: { state: string } }[] }[] };
  expect(saved.connections).toHaveLength(1);
  expect(saved.connections[0]!.verb).toBe("calls");
  expect(saved.connections[0]!.unverified).toBeUndefined();
  expect(saved.connections[0]!.evidence.map((each) => each.capture.state)).toEqual(["captured", "captured"]);
  // The refresh hands down the map with the new Connection.
  await expect(page.locator("[data-connections-editor] [data-connection]")).toHaveCount(1);
});

test("an approval against a Workspace map that changed since review is refused, and nothing is written", async ({ page }) => {
  const seen = await revision();
  held = { phase: "complete", revision: seen, rows: [row(SECOND, fulfil(), true)] };
  const section = await open(page);
  const review = section.locator("[data-discovery-review]");
  await expect(review).toBeVisible();

  // Someone changes the Workspace map after the review was prepared.
  const changed = await api.post(`/api/workspaces/externals?id=${encodeURIComponent(workspaceId)}`, {
    headers: { Origin: origin },
    data: { baseRevision: seen, key: "n8n:order-sync", kind: "workflow", name: "Order sync workflow" },
  });
  expect(changed.ok()).toBe(true);
  const before = await mapBytes();

  await review.locator("[data-discovery-row]").first().getByRole("checkbox").check();
  await review.getByRole("button", { name: "Approve selected (1)" }).click();
  await review.getByRole("alertdialog").getByRole("button", { name: "Approve 1 Connection" }).click();

  const refusal = review.locator("[data-discovery-refusal]");
  await expect(refusal).toContainText("The Workspace map was not changed.");
  expect(await mapBytes()).toBe(before);
  expect(decisions).toEqual([{ action: "approve", runId: "relationship-discovery-0", seenWorkspaceRevision: seen, candidateIds: [SECOND] }]);
  await expect(refusal.getByRole("button", { name: "Run discovery again" })).toBeEnabled();

  await refusal.getByRole("button", { name: "Discard proposal" }).click();
  await expect(section.locator("[data-discovery-outcome='discarded']")).toBeVisible();
  expect(decisions.at(-1)).toEqual({ action: "discard", runId: "relationship-discovery-0" });
  expect(await mapBytes()).toBe(before);
});
