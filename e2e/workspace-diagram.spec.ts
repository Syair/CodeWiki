import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { blockingViolations } from "./helpers";

/**
 * Journey: a Workspace drawn as one diagram of its members (COD-280). Two
 * scratch checkouts are registered for the run: `shop-web` hands over from
 * one of its Features to one of `shop-api`'s, and depends on the package
 * `shop-api` publishes. The diagram has to draw both arrows, a dashed one and
 * a solid one, and list the evidence of each.
 *
 * `shop-web` also requests a route `shop-api` serves, an API call (COD-281).
 *
 * The same two members are read as one Feature map (COD-282): each member's
 * Features as boxes, the hand-over drawn from one Feature to the other, and
 * the API call between the Features whose files make and serve it (COD-284).
 *
 * The suite's server reads the machine's registry, so this spec registers the
 * two checkouts and a workspace over them, saved in the same scratch folder,
 * and removes all three when done.
 */

const WEB_FEATURE = "01M9WS0000000000000000000A";
const API_FEATURE = "01M9WS0000000000000000000B";

let origin: string;
let api: APIRequestContext;
let scratch: string;
let workspaceId: string;
const paths: string[] = [];

/** A Feature map of one Feature citing `file`, written as a person would commit it. */
function featureMap(mapId: string, feature: { featureId: string; name: string; handsOverTo: unknown[] }, file: string) {
  return JSON.stringify({
    schemaVersion: 3,
    mapId,
    appScope: "A shop.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [
      {
        ...feature,
        userGoal: `Goal of ${feature.name}.`,
        actor: "A shopper",
        expectedOutcome: `Outcome of ${feature.name}.`,
        boundary: `Boundary of ${feature.name}.`,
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

/** Register a scratch checkout with a wiki, and give that wiki its Project id. */
async function checkout(name: string, manifest: object, source: Record<string, string>): Promise<{ path: string; projectId: string }> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), JSON.stringify(manifest));
  for (const [file, text] of Object.entries(source)) {
    await mkdir(dirname(join(path, file)), { recursive: true });
    await writeFile(join(path, file), text);
  }
  const added = await api.post("/api/projects", { data: { path, name }, headers: { Origin: origin } });
  expect(added.ok()).toBe(true);
  paths.push(path);
  const minted = await api.post("/api/projects/id", { data: { path }, headers: { Origin: origin } });
  expect(minted.ok()).toBe(true);
  return { path, projectId: ((await minted.json()) as { projectId: string }).projectId };
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-workspace-"));
  const shopApi = await checkout(
    "shop-api",
    { name: "@shop/api-client", version: "1.2.0" },
    { "src/app/api/orders/route.ts": "export async function GET() {\n  return Response.json([]);\n}\n" },
  );
  const shopWeb = await checkout(
    "shop-web",
    { name: "shop-web", dependencies: { "@shop/api-client": "^1.2.0" } },
    { "src/orders.ts": 'export const orders = () => fetch("/api/orders");\n' },
  );
  await writeFile(
    join(shopApi.path, ".codewiki", "feature-map.json"),
    featureMap("01M9WS00000000000000000M0B", { featureId: API_FEATURE, name: "Issue a session", handsOverTo: [] }, "src/app/api/orders/route.ts"),
  );
  await writeFile(
    join(shopWeb.path, ".codewiki", "feature-map.json"),
    featureMap("01M9WS00000000000000000M0A", {
      featureId: WEB_FEATURE,
      name: "Log in",
      handsOverTo: [{ projectId: shopApi.projectId, featureId: API_FEATURE }],
    }, "src/orders.ts"),
  );
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E workspace diagram", members: [shopWeb.path, shopApi.path], location: join(scratch, "workspace") },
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

test("a Workspace draws its members, a hand-over and a package dependency between them, each with its evidence", async ({
  page,
}) => {
  await page.goto(`/w/${encodeURIComponent(workspaceId)}`);
  const diagram = page.locator("[data-system-diagram]");
  await expect(diagram.getByRole("heading", { name: "How the members relate" })).toBeVisible();

  const members = diagram.getByRole("list", { name: "Members" });
  await expect(members.getByRole("link", { name: /shop-web.*1 Feature/ })).toBeVisible();
  await expect(members.getByRole("link", { name: /shop-api.*1 Feature/ })).toHaveAttribute(
    "href",
    /^\/p\/[0-9A-Z]{26}\/wiki\/features\?checkout=[a-f0-9]{64}$/,
  );

  // The diagram is the Overview's main content: under the search entry, above the members at a glance (COD-302).
  const top = async (selector: string) => (await page.locator(selector).first().boundingBox())!.y;
  expect(await top("form[role=search]")).toBeLessThan(await top("[data-system-diagram]"));
  expect(await top("[data-system-diagram]")).toBeLessThan(await top("[data-member-glance]"));

  const handOver = diagram.locator("g[data-flow-arrow][data-arrow-kind='hand-over']");
  const dependency = diagram.locator("g[data-flow-arrow][data-arrow-kind='package']");
  await expect(handOver).toHaveCount(1);
  await expect(dependency).toHaveCount(1);
  const call = diagram.locator("g[data-flow-arrow][data-arrow-kind='api']");
  await expect(call).toHaveCount(1);
  await expect(call.locator("path")).not.toHaveAttribute("stroke-dasharray", /./);
  await expect(handOver.locator("path")).toHaveAttribute("stroke-dasharray", /\d/);
  await expect(dependency.locator("path")).not.toHaveAttribute("stroke-dasharray", /./);

  // Each arrow is read as a sentence, and its label lists its evidence.
  const handOverLabel = diagram.getByRole("button", {
    name: "Done with Log in in shop-web, the user goes on to Issue a session in shop-api.",
  });
  await handOverLabel.click();
  const handOvers = diagram.getByRole("region", { name: "Hand-overs from shop-web to shop-api" });
  await expect(handOvers.locator("[data-arrow-evidence='hand-over'] li")).toHaveText(
    "Done with Log in in shop-web, the user goes on to Issue a session in shop-api.",
  );
  await expect(handOvers.getByRole("link", { name: "Issue a session", exact: true })).toHaveAttribute(
    "href",
    new RegExp(`/wiki/features/issue-a-session--${API_FEATURE}\\?checkout=[a-f0-9]{64}$`),
  );

  // The keyboard reaches the other label and opens it too.
  const dependencyLabel = diagram.getByRole("button", { name: "shop-web depends on @shop/api-client, a package of shop-api." });
  await dependencyLabel.focus();
  await page.keyboard.press("Enter");
  const manifest = diagram.getByRole("region", { name: "Package dependencies from shop-web to shop-api" });
  await expect(manifest.locator("[data-arrow-evidence='package'] li")).toHaveText(
    /package\.json\s+dependencies\s+"@shop\/api-client": "\^1\.2\.0"/,
  );

  await diagram.getByRole("button", { name: "shop-web calls GET /api/orders, a route of shop-api." }).click();
  const request = diagram.getByRole("region", { name: "API calls from shop-web to shop-api" });
  await expect(request.locator("[data-arrow-evidence='api'] li")).toHaveText(
    /src\/orders\.ts:1\s+fetch\("\/api\/orders"\).*GET \/api\/orders at src\/app\/api\/orders\/route\.ts:1/s,
  );

  expect(await blockingViolations(page)).toEqual([]);

  // For visual review, as screenshots.spec.ts does: only the registered members make this picture.
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await handOverLabel.click();
    await diagram.screenshot({ path: "screenshots/desktop-11-workspace-diagram.png" });
    await diagram.getByRole("button", { name: /^shop-web calls / }).click();
    await diagram.screenshot({ path: "screenshots/desktop-11b-workspace-api-call.png" });
  }
});

test("a Workspace's Feature map joins the Features of its members, and leaves each Feature to its own project", async ({
  page,
}) => {
  await page.goto(`/w/${encodeURIComponent(workspaceId)}`);
  await page.getByRole("link", { name: /every member.s Features on one map/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "E2E workspace diagram: Feature map" })).toBeVisible();

  // Each member's Features are boxes, and the hand-over joins the two Features themselves, dashed across members.
  const web = page.getByRole("list", { name: "Features of shop-web that hand over" });
  await expect(web.getByRole("link", { name: "Log in" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Features of shop-api that hand over" }).getByRole("link", { name: "Issue a session" })).toBeVisible();
  const arrow = page.locator("g[data-flow-arrow][data-arrow-kind='hand-over'][data-across-members='true']");
  await expect(arrow).toHaveCount(1);
  await expect(arrow.locator("path")).toHaveAttribute("stroke-dasharray", /\d/);
  await expect(page.locator("[data-across-hand-overs] li")).toHaveText(
    "Done with Log in in shop-web, the user goes on to Issue a session in shop-api.",
  );
  // The request in shop-web's src/orders.ts reaches the route shop-api's Feature cites: a dotted line between the two Features.
  const call = page.locator("g[data-flow-arrow][data-arrow-kind='call']");
  await expect(call).toHaveCount(1);
  await expect(call.locator("path")).toHaveAttribute("stroke-dasharray", "1.5 3");
  await expect(page.locator("[data-calls] > li")).toHaveAttribute(
    "aria-label",
    "Log in in shop-web calls GET /api/orders, served by Issue a session in shop-api.",
  );
  expect(await blockingViolations(page)).toEqual([]);

  // Select a Feature: the path through it is lit, and it is read beside the map.
  await web.getByRole("link", { name: "Log in" }).click();
  const detail = page.locator("[data-selected-feature]");
  await expect(detail.getByRole("heading", { name: "Log in" })).toBeVisible();
  await expect(arrow).toHaveAttribute("data-emphasis", "lit");

  // Follow its hand-over into the other member.
  await detail.locator("[data-goes-to]").getByRole("link", { name: "Issue a session" }).click();
  await expect(detail.getByRole("heading", { name: "Issue a session" })).toBeVisible();
  await expect(detail.locator("[data-reached-from]")).toHaveText("Log in in shop-web");
  await expect(detail.locator("[data-called-by]")).toContainText("Log in in shop-web, on GET /api/orders");
  await expect(detail.getByRole("link", { name: /Open in shop-api.s Feature map/ })).toHaveAttribute(
    "href",
    new RegExp(`^/p/[0-9A-Z]{26}/wiki/features/issue-a-session--${API_FEATURE}\\?checkout=[a-f0-9]{64}$`),
  );
  expect(await blockingViolations(page)).toEqual([]);

  // Every selection is a URL: Back returns to the Feature it came from.
  await page.goBack();
  await expect(detail.getByRole("heading", { name: "Log in" })).toBeVisible();

  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: "screenshots/desktop-11c-workspace-feature-map-feature.png", fullPage: true });
    await page.getByRole("navigation", { name: "Levels of the Workspace map" }).getByRole("link", { name: "Feature map" }).click();
    await expect(detail).toHaveCount(0);
    await page.screenshot({ path: "screenshots/desktop-11d-workspace-feature-map.png", fullPage: true });
  }
});

test("a Hand-over destination stays selected across Overview, Projects and the Feature map", async ({ page }) => {
  const base = `/w/${encodeURIComponent(workspaceId)}`;
  await page.goto(base);
  const diagram = page.locator("[data-system-diagram]");
  await diagram.getByRole("button", { name: /Done with Log in/ }).click();
  await diagram.getByRole("link", { name: "Show Issue a session on the Workspace map" }).click();
  const selected = page.locator("[data-selected-feature]").getByRole("heading", { name: "Issue a session" });
  await expect(selected).toBeVisible();
  const fields = new URL(page.url()).search;
  expect(new URLSearchParams(fields).get("f")).toBe(API_FEATURE);
  const sections = page.getByRole("navigation", { name: "Workspace sections" });
  const overview = page.getByRole("navigation", { name: "Levels of the Workspace map" })
    .getByRole("link", { name: "E2E workspace diagram" });
  await expect(overview).toHaveAttribute("href", base + fields);
  await overview.click();
  await expect(diagram.getByRole("button", { name: /Done with Log in/ })).toHaveAttribute("aria-expanded", "true");
  await expect(diagram.locator("[data-workspace-map-link]")).toHaveAttribute("href", base + "/map" + fields);
  await sections.getByRole("link", { name: "Projects" }).click();
  await expect(page).toHaveURL(base + "/projects" + fields);
  await page.reload();
  await expect(sections.getByRole("link", { name: "Feature Map" })).toHaveAttribute("href", base + "/map" + fields);
  await sections.getByRole("link", { name: "Feature Map" }).click();
  await expect(selected).toBeVisible();
});

test("an old Workspace link refuses a newly bound checkout even if it shares the Project id", async ({ page }) => {
  await page.goto(`/w/${encodeURIComponent(workspaceId)}`);
  const member = page.locator("[data-system-diagram]").getByRole("link", { name: /shop-api.*1 Feature/ });
  const href = await member.getAttribute("href");
  const projectId = href!.split("/")[2];
  const path = join(scratch, "api-copy");
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, ".codewiki", "policy.json"), JSON.stringify({ project: { id: projectId } }));
  const headers = { Origin: origin };
  expect((await api.post("/api/projects", { data: { path }, headers })).ok()).toBe(true);
  paths.push(path);
  expect((await api.post("/api/projects/binding", { data: { projectId, path }, headers })).ok()).toBe(true);
  await page.goto(href!);
  await expect(page.getByRole("heading", { name: "This linked Feature map is not opened" })).toBeVisible();
  await page.goto(`/w/${encodeURIComponent(workspaceId)}`);
  await expect(page.locator("[data-system-diagram]")).toBeVisible();
  await expect(member).toHaveCount(0);
});
