import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { blockingViolations, projectUrl } from "./helpers";

/**
 * Journey: a person reviews what an **Agent** wrote to a Workspace's map
 * (COD-289). An Agent working in repo A recorded, through the Live endpoint,
 * that "Check out" publishes to the order-sync workflow, an **External** it
 * added, and that the workflow triggers a Feature of repo B that repo B's
 * map does not hold. Each is marked unverified, and listed apart under the
 * Workspace Feature map. Approving the Connection before its External says
 * why it cannot be approved yet; approving the External, then the
 * Connection, runs the app's checks and clears each mark, capturing the
 * evidence against repo A's checkout; approving the second names the Feature
 * repo B does not hold, and rejecting it removes it.
 *
 * The Agent's write is the file it leaves: the Live endpoint's own path to
 * it is covered by scripts/mcp-bundle.test.ts. The suite's server reads the
 * machine's registry, so this spec registers two scratch checkouts and a
 * workspace over them, and removes all three when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
const paths: string[] = [];
const made: string[] = [];

const PUBLISH = "export function publishOrder(id: string) {\n  return id;\n}\n";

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

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=CodeWiki e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd, stdio: "pipe" });

/** Register a scratch checkout with one committed source file, a Project id and a one-Feature map; its Project id. */
async function checkout(name: string, mapId: string, featureId: string, feature: string): Promise<string> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await mkdir(join(path, "src"), { recursive: true });
  await writeFile(join(path, "src", "publish.ts"), PUBLISH);
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  git(path, "init", "-q", "-b", "main");
  git(path, "add", "src", "package.json");
  git(path, "commit", "-q", "-m", "init");
  const added = await api.post("/api/projects", { data: { path, name }, headers: { Origin: origin } });
  expect(added.ok()).toBe(true);
  paths.push(path);
  const minted = await api.post("/api/projects/id", { data: { path }, headers: { Origin: origin } });
  expect(minted.ok()).toBe(true);
  await writeFile(join(path, ".codewiki", "feature-map.json"), featureMap(mapId, featureId, feature));
  return ((await minted.json()) as { projectId: string }).projectId;
}

const CHECK_OUT = "01M9RV0000000000000000000A";
const FULFIL = "01M9RV0000000000000000000B";
const GHOST = "01M9RV0000000000000000000C";
const PUBLISHES_ID = "01M9RV000000000000000000P1";
const GHOST_ID = "01M9RV000000000000000000P2";

let folder: string;
let workspaceId: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-review-"));
  const web = await checkout("shop-web", "01M9RV00000000000000000M0A", CHECK_OUT, "Check out");
  const apiId = await checkout("shop-api", "01M9RV00000000000000000M0B", FULFIL, "Fulfil an order");
  folder = join(scratch, "shop");
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E review", members: paths, location: folder },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  made.push(workspaceId);
  // What the Live endpoint leaves for an Agent in shop-web with no reach into shop-api.
  const out = { state: "uncaptured", reason: "Written through the Live endpoint." };
  await writeFile(
    join(folder, "workspace-map.json"),
    `${JSON.stringify(
      {
        schemaVersion: 3,
        externals: [{ key: "n8n:order-sync", kind: "workflow", name: "Order sync workflow", note: "Hourly.", unverified: true }],
        connections: [
          {
            connectionId: PUBLISHES_ID,
            from: { kind: "feature", projectId: web, featureId: CHECK_OUT },
            to: { kind: "external", key: "n8n:order-sync" },
            verb: "publishes-to",
            note: "Every placed order is posted to the n8n webhook.",
            evidence: [{ projectId: web, reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" }, capture: out }],
            unverified: true,
          },
          {
            connectionId: GHOST_ID,
            from: { kind: "external", key: "n8n:order-sync" },
            to: { kind: "feature", projectId: apiId, featureId: GHOST },
            verb: "triggers",
            note: "",
            evidence: [],
            unverified: true,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
});

test.afterAll(async () => {
  for (const id of made) await api.delete("/api/workspaces", { data: { id }, headers: { Origin: origin } });
  for (const path of paths) await api.delete("/api/projects", { data: { path }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

type Saved = {
  externals: { key: string; unverified?: true }[];
  connections: { connectionId: string; unverified?: true; evidence: { capture: { state: string } }[] }[];
};
const saved = async () => JSON.parse(await readFile(join(folder, "workspace-map.json"), "utf8")) as Saved;

const PUBLISHES = "Check out in shop-web publishes to Order sync workflow.";

test("a person approves and rejects what an Agent wrote, each approval running the app's checks", async ({ page }) => {
  await page.goto(await projectUrl(page, `/wiki/workspace/map?w=${encodeURIComponent(workspaceId)}`));
  await expect(page.getByRole("heading", { level: 1, name: "E2E review: Feature map" })).toBeVisible();
  const review = page.getByRole("region", { name: "Written by an Agent, not verified" });
  await expect(review.locator("[data-review-external]")).toHaveCount(1);
  await expect(review.locator("[data-review-connection]")).toHaveCount(2);
  // The map marks them too, and the editors below list them with their mark.
  await expect(page.locator("[data-external-box='n8n:order-sync']")).toHaveAttribute("aria-label", /Not verified\.$/);
  await expect(page.locator("[data-externals-editor] [data-external='n8n:order-sync']")).toContainText("not verified");
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await review.screenshot({ path: "screenshots/desktop-19-workspace-review.png" });
  }

  // A checked Connection never hangs off an External nobody has checked.
  const publishes = review.locator(`[data-review-connection='${PUBLISHES_ID}']`);
  await expect(async () => {
    await publishes.getByRole("button", { name: `Approve: ${PUBLISHES}` }).click();
    await expect(publishes.getByRole("alert")).toContainText("is not verified yet; approve it first.", { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });

  await review.getByRole("button", { name: "Approve: Order sync workflow", exact: true }).click();
  await expect(review.locator("[data-review-external]")).toHaveCount(0);
  expect((await saved()).externals).toEqual([{ key: "n8n:order-sync", kind: "workflow", name: "Order sync workflow", note: "Hourly." }]);

  await review.getByRole("button", { name: `Approve: ${PUBLISHES}` }).click();
  await expect(review.locator("[data-review-connection]")).toHaveCount(1);
  const approved = (await saved()).connections.find((each) => each.connectionId === PUBLISHES_ID)!;
  expect(approved.unverified).toBeUndefined();
  expect(approved.evidence.map((entry) => entry.capture.state)).toEqual(["captured"]);

  // The Agent named a Feature shop-api's map does not hold: approving says so and writes nothing.
  const ghost = review.locator(`[data-review-connection='${GHOST_ID}']`);
  await ghost.getByRole("button", { name: /^Approve:/ }).click();
  await expect(ghost.getByRole("alert")).toContainText("shop-api's Feature map does not hold the Feature");
  expect((await saved()).connections.find((each) => each.connectionId === GHOST_ID)?.unverified).toBe(true);

  await ghost.getByRole("button", { name: /^Reject:/ }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Reject and remove" }).click();
  await expect(review).toHaveCount(0);
  expect((await saved()).connections.map((each) => each.connectionId)).toEqual([PUBLISHES_ID]);
});
