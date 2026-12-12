import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations } from "./helpers";

/**
 * Journey: relationship discovery through the real routes (COD-312). Where
 * `workspace-relationship-discovery.spec.ts` fakes the run and decision
 * routes to test the section, here both are the app's: the scan reads two git
 * checkouts whose code calls across them, the run prepares and seals real
 * evidence, and the approval verifies it again and writes the Workspace map.
 *
 * Only the model is faked. The DeepSeek API Agent is pointed at a stub server
 * this spec starts, with a fake key, through the e2e profile's model endpoint
 * (`src/lib/agents/test-endpoint.ts`): a file in the test state directory
 * that a production build never reads. One response skips the last row to
 * exercise a partial result and an explicit retry.
 *
 * shop-web's Check out posts to a route shop-api's Fulfil an order serves, and
 * its Follow an order reads one Report order status serves. Everything is
 * removed when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let folder: string;
let workspaceId: string;
let web: string;
let stub: Server;
const paths: string[] = [];
const sent: { authorization: string | undefined; candidates: string[] }[] = [];
let omitNext = false;

const KEY = "codewiki-e2e-discovery";
const endpointFile = () => join(process.env.CODEWIKI_TEST_STATE_DIR!, "test-model-endpoints.json");

const FEATURES = {
  checkOut: { id: "01M9RQ0000000000000000000A", name: "Check out", file: "src/checkout.ts" },
  follow: { id: "01M9RQ0000000000000000000B", name: "Follow an order", file: "src/follow.ts" },
  fulfil: { id: "01M9RQ0000000000000000000C", name: "Fulfil an order", file: "app/api/orders/route.ts" },
  status: { id: "01M9RQ0000000000000000000D", name: "Report order status", file: "app/api/orders/status/route.ts" },
};

const SOURCES = {
  [FEATURES.checkOut.file]: 'export async function placeOrder() {\n  return fetch("/api/orders", { method: "POST" });\n}\n',
  [FEATURES.follow.file]: 'export async function followOrder() {\n  return fetch("/api/orders/status");\n}\n',
  [FEATURES.fulfil.file]: 'export async function POST() {\n  return new Response("placed");\n}\n',
  [FEATURES.status.file]: 'export async function GET() {\n  return new Response("shipped");\n}\n',
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=discovery@example.test", "-c", "user.name=Discovery", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

function feature({ id, name, file }: (typeof FEATURES)[keyof typeof FEATURES]) {
  return {
    featureId: id,
    name,
    handsOverTo: [],
    userGoal: `Goal of ${name}.`,
    actor: "A shopper",
    expectedOutcome: `Outcome of ${name}.`,
    boundary: `Boundary of ${name}.`,
    nonGoals: [],
    domainId: null,
    evidence: [{ reference: { kind: "lines", path: file, lines: [1, 3] }, capture: { state: "uncaptured" } }],
    pages: [],
    stateCharts: { applicability: "not-applicable", reason: "One step." },
  };
}

const write = (method: "post" | "delete", url: string, data: object) => api[method](url, { data, headers: { Origin: origin } });

/** A registered, committed checkout with a Project id and a Feature map; its path. */
async function checkout(name: string, mapId: string, features: (typeof FEATURES)[keyof typeof FEATURES][]) {
  const path = join(scratch, name);
  for (const { file } of features) {
    await mkdir(join(path, file, ".."), { recursive: true });
    await writeFile(join(path, file), SOURCES[file]!);
  }
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  await writeFile(join(path, ".gitignore"), ".codewiki/\n");
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, ".codewiki", "feature-map.json"), JSON.stringify({
    schemaVersion: 3, mapId, appScope: "A shop.", checkedScope: [], unknowns: [], featureDomains: [],
    features: features.map(feature), retiredFeatures: [],
  }));
  git(path, "init", "-b", "main");
  git(path, "add", "-A");
  git(path, "commit", "-m", "Initial");
  expect((await write("post", "/api/projects", { path, name })).ok()).toBe(true);
  paths.push(path);
  const minted = await write("post", "/api/projects/id", { path });
  expect(minted.ok()).toBe(true);
  return { path, projectId: ((await minted.json()) as { projectId: string }).projectId };
}

/** A chat completion citing one pair for every candidate it judges. */
async function answer(body: string) {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
  const prompt = messages.find(({ role }) => role === "user")!.content;
  const rows = JSON.parse(prompt.split("\n").at(-1)!) as { candidateId: string; evidence: { id: string }[] }[];
  const decisions = rows.map((row) => ({
    candidateId: row.candidateId,
    decision: "connection",
    evidenceIds: [row.evidence[0]!.id],
    justification: "The caller's request reaches the route the other member serves.",
  }));
  if (omitNext) {
    decisions.pop();
    omitNext = false;
  }
  return { rows, completion: {
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ decisions }) } }],
    usage: { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: 120 },
  } };
}

test.beforeAll(async ({ playwright, baseURL }) => {
  expect(process.env.CODEWIKI_TEST_STATE_DIR, "The e2e profile sets the test state directory").toBeTruthy();
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "cw-discovery-real-"));

  stub = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    if (req.method !== "POST" || req.url !== "/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    const { rows, completion } = await answer(body);
    sent.push({ authorization: req.headers.authorization, candidates: rows.map(row => row.candidateId) });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(completion));
  }).listen(0, "127.0.0.1");
  await once(stub, "listening");

  web = (await checkout("shop-web", "01M9RQ00000000000000000M0A", [FEATURES.checkOut, FEATURES.follow])).path;
  const shopApi = await checkout("shop-api", "01M9RQ00000000000000000M0B", [FEATURES.fulfil, FEATURES.status]);
  folder = join(scratch, "shop");
  const created = await write("post", "/api/workspaces", { name: "E2E real discovery", members: paths, location: folder });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  expect(shopApi.projectId).toBeTruthy();
});

test.afterAll(async () => {
  await rm(endpointFile(), { force: true });
  stub?.close();
  if (workspaceId) await write("delete", "/api/workspaces", { id: workspaceId });
  for (const path of paths) await write("delete", "/api/projects", { path });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** The Workspace map's bytes, or null while there is no file. */
const mapBytes = async () => {
  const file = join(folder, "workspace-map.json");
  return (await stat(file).catch(() => null)) ? readFile(file, "utf8") : null;
};

async function scan(page: Page) {
  await page.goto(`/w/${encodeURIComponent(workspaceId)}/map`);
  await expect(page.getByRole("heading", { level: 1, name: "E2E real discovery: Feature map" })).toBeVisible();
  const section = page.getByRole("region", { name: "Relationship discovery" });
  const start = section.getByRole("button", { name: "Discover cross-project calls" });
  await expect(start).toBeEnabled({ timeout: 30_000 });
  const before = sent.length;
  const request = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === "/api/workspaces/relationship-discovery");
  await start.click();
  expect((await request).postDataJSON()).toEqual({ mode: "local" });
  const review = section.locator("[data-discovery-review]");
  await expect(review).toBeVisible({ timeout: 45_000 });
  await expect(review).toContainText("0 model requests");
  await expect(review.getByRole("button", { name: "Approve selected (0)" })).toBeDisabled();
  await expect(review.getByRole("checkbox")).toHaveCount(0);
  expect(sent).toHaveLength(before);
  return { section, review };
}

test("a local scan with no available Agent shows code and survives setup without approving anything", async ({ page }) => {
  const before = await mapBytes();
  await page.route("**/api/agents*", route => route.fulfill({ json: { agents: [] } }));
  const { section, review } = await scan(page);
  await expect(review.locator("[data-discovery-row]")).toHaveCount(2);
  await expect(review).toContainText(FEATURES.checkOut.file);
  await expect(review).toContainText("Local scan only");
  await expect(review.getByRole("button", { name: /Evaluate/ })).toHaveCount(0);
  await review.getByRole("link", { name: "Open Model setup" }).click();
  await page.getByRole("link", { name: /Return to task/ }).click();
  await expect(review.locator("[data-discovery-row]")).toHaveCount(2);
  await review.getByRole("button", { name: "Discard proposal" }).click();
  await expect(section.locator("[data-discovery-outcome='discarded']")).toBeVisible();
  expect(sent).toHaveLength(0);
  expect(await mapBytes()).toBe(before);
});

/** An explicit evaluation uses the local API stub with a fake key. */
async function discover(page: Page, partial = false) {
  const { port } = stub.address() as AddressInfo;
  await writeFile(endpointFile(), JSON.stringify({ deepseek: { baseUrl: `http://127.0.0.1:${port}`, apiKey: KEY } }));
  const { section, review } = await scan(page);
  const before = sent.length;
  const original = await mapBytes();
  await section.getByRole("button", { name: /^DeepSeek API\b/ }).click();
  omitNext = partial;
  await review.getByRole("button", { name: /^Evaluate \d+ candidate/ }).click();
  if (partial) {
    await expect(review).toContainText("omitted a decision");
    await expect(review.getByRole("checkbox")).toHaveCount(1);
    await page.reload();
    await review.getByRole("button", { name: "Retry 1 pending candidate" }).click();
    await expect(review).toContainText("2 model requests across all attempts");
    const [first, retry] = sent.slice(before);
    expect(first!.candidates).toHaveLength(2);
    expect(retry!.candidates).toEqual(first!.candidates.slice(1));
  }
  await expect(review).toContainText("Providers reported");
  await expect(review.locator("[data-committable=true]").first()).toBeVisible();
  expect(await mapBytes()).toBe(original);
  // The real run asked the stub, with the fake key only.
  expect(sent.length).toBeGreaterThan(before);
  expect(sent.slice(before).every(({ authorization }) => authorization === `Bearer ${KEY}`)).toBe(true);
  return { section, review };
}

/** The review's row for the candidate that starts at `from`. */
const rowFrom = (review: ReturnType<Page["locator"]>, from: string) =>
  review.locator("[data-discovery-row]").filter({ hasText: from });

test("a person approves one committable candidate the real run proposed, and exactly that Connection is written", async ({ page }) => {
  const before = await mapBytes();
  const { section, review } = await discover(page, true);
  const row = rowFrom(review, FEATURES.checkOut.name);
  await expect(row).toHaveAttribute("data-committable", "true");
  await expect(rowFrom(review, FEATURES.follow.name)).toHaveAttribute("data-committable", "true");
  expect(await blockingViolations(page)).toEqual([]);

  await row.getByRole("checkbox").check();
  await review.getByRole("button", { name: "Approve selected (1)" }).click();
  expect(await mapBytes()).toBe(before);
  await review.getByRole("alertdialog", { name: "Approve 1 Connection?" }).getByRole("button", { name: "Approve 1 Connection" }).click();
  await expect(section.locator("[data-discovery-outcome='approved']")).toContainText("1 Connection added to the Workspace map.");

  const saved = JSON.parse((await mapBytes())!) as {
    connections: {
      from: { featureId: string }; to: { featureId: string }; verb: string; unverified?: true;
      evidence: { reference: { path: string }; capture: { state: string } }[];
    }[];
  };
  expect(saved.connections).toHaveLength(1);
  const [connection] = saved.connections;
  expect(connection).toMatchObject({ from: { featureId: FEATURES.checkOut.id }, to: { featureId: FEATURES.fulfil.id }, verb: "calls" });
  expect(connection!.unverified).toBeUndefined();
  expect(connection!.evidence.map(({ reference }) => reference.path).sort()).toEqual([FEATURES.fulfil.file, FEATURES.checkOut.file].sort());
  expect(connection!.evidence.every(({ capture }) => capture.state === "captured")).toBe(true);
  await expect(page.locator("[data-connections-editor] [data-connection]")).toHaveCount(1);
});

test("an approval after the cited source changed is refused, and the Workspace map is unchanged", async ({ page }) => {
  const { section, review } = await discover(page);
  const row = rowFrom(review, FEATURES.follow.name);
  await expect(row).toHaveAttribute("data-committable", "true");
  const before = await mapBytes();

  // The caller's code changes after the review was prepared.
  const file = join(web, FEATURES.follow.file);
  await writeFile(file, SOURCES[FEATURES.follow.file]!.replace("/api/orders/status", "/api/orders/status?full=1"));
  try {
    await row.getByRole("checkbox").check();
    await review.getByRole("button", { name: "Approve selected (1)" }).click();
    await review.getByRole("alertdialog").getByRole("button", { name: "Approve 1 Connection" }).click();

    const refusal = review.locator("[data-discovery-refusal]");
    await expect(refusal).toContainText(`Cited source ${FEATURES.follow.file} changed since review.`);
    await expect(refusal).toContainText("The Workspace map was not changed.");
    expect(await mapBytes()).toBe(before);

    await refusal.getByRole("button", { name: "Discard proposal" }).click();
    await expect(section.locator("[data-discovery-outcome='discarded']")).toBeVisible();
    expect(await mapBytes()).toBe(before);
  } finally {
    git(web, "checkout", "--", FEATURES.follow.file);
  }
});
