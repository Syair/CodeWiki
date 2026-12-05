import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { blockingViolations, projectUrl } from "./helpers";

/**
 * Journey: a person moves the cross-member **Hand-over**s a member's own
 * Feature map still holds into the Workspace's `workspace-map.json`
 * (COD-291). shop-web's "Log in" hands over to shop-api's "Issue a session"
 * and to shop-pay's "Take a payment", both written into shop-web's map
 * before a Workspace held them. The Workspace holds shop-web and shop-api
 * only, so the first moves and the second is listed as one it cannot place,
 * with why. Nothing is written until the person confirms; afterwards the
 * Workspace's file holds the first, shop-web's map holds only the second,
 * and the map draws the same arrow as before.
 *
 * The suite's server reads the machine's registry, so this spec registers
 * three scratch checkouts and a workspace over two of them, and removes them
 * all when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
const paths: string[] = [];
let workspaceId: string;
let folder: string;

const LOG_IN = "01M9RW0000000000000000000A";
const SESSION = "01M9RW0000000000000000000B";
const PAYMENT = "01M9RW0000000000000000000C";

function featureMap(mapId: string, featureId: string, name: string, handsOverTo: object[] = []) {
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
        evidence: [{ reference: { kind: "file", path: "package.json" }, capture: { state: "uncaptured" } }],
        pages: [],
        stateCharts: { applicability: "not-applicable", reason: "One step." },
      },
    ],
    retiredFeatures: [],
  });
}

/** Register a scratch checkout with a Project id; its path and Project id. */
async function checkout(name: string): Promise<{ path: string; projectId: string }> {
  const path = join(scratch, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, "package.json"), `{ "name": "${name}" }\n`);
  const added = await api.post("/api/projects", { data: { path, name }, headers: { Origin: origin } });
  expect(added.ok()).toBe(true);
  paths.push(path);
  const minted = await api.post("/api/projects/id", { data: { path }, headers: { Origin: origin } });
  expect(minted.ok()).toBe(true);
  return { path, projectId: ((await minted.json()) as { projectId: string }).projectId };
}

let web: { path: string; projectId: string };
let shopApi: { path: string; projectId: string };
let pay: { path: string; projectId: string };

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-move-"));
  [web, shopApi, pay] = [await checkout("shop-web"), await checkout("shop-api"), await checkout("shop-pay")];
  await writeFile(join(shopApi.path, ".codewiki", "feature-map.json"), featureMap("01M9RW00000000000000000M0B", SESSION, "Issue a session"));
  await writeFile(join(pay.path, ".codewiki", "feature-map.json"), featureMap("01M9RW00000000000000000M0C", PAYMENT, "Take a payment"));
  await writeFile(
    join(web.path, ".codewiki", "feature-map.json"),
    featureMap("01M9RW00000000000000000M0A", LOG_IN, "Log in", [
      { projectId: shopApi.projectId, featureId: SESSION, unverified: true },
      { projectId: pay.projectId, featureId: PAYMENT },
    ]),
  );
  folder = join(scratch, "shop");
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E move", members: [web.path, shopApi.path], location: folder },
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

const webMap = () => readFile(join(web.path, ".codewiki", "feature-map.json"), "utf8");
const exists = (path: string) => readFile(path).then(() => true, () => false);

test("a person moves the Hand-overs a member's map holds into the Workspace, after seeing what moves and what cannot", async ({ page }) => {
  await page.goto(await projectUrl(page, `/wiki/workspace/map?w=${encodeURIComponent(workspaceId)}`));
  await expect(page.getByRole("heading", { level: 1, name: "E2E move: Feature map" })).toBeVisible();
  const arrow = page.locator("[data-arrow-kind='hand-over']");
  await expect(arrow).toHaveCount(1);

  const move = page.getByRole("region", { name: "Hand-overs kept in members’ own maps" });
  await expect(move.locator("[data-move-entry]")).toHaveCount(1);
  await expect(move.locator("[data-move-entry]")).toContainText("Log in in shop-web goes on to Issue a session in shop-api");
  await expect(move.locator("[data-unplaced-entry]")).toHaveCount(1);
  await expect(move.locator("[data-unplaced-entry]")).toContainText("Log in in shop-web goes on to Take a payment in shop-pay");
  await expect(move.locator("[data-unplaced-entry]")).toContainText(`No Workspace on this machine holds both shop-web and shop-pay (project ${pay.projectId}).`);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await move.screenshot({ path: "screenshots/desktop-20-workspace-hand-over-move.png" });
  }

  // Asking is not confirming: nothing is written until the person says so.
  await move.getByRole("button", { name: "Move 1 Hand-over here…" }).click();
  const confirm = move.getByRole("alertdialog");
  await expect(confirm).toContainText("taken out of the Feature map of shop-web");
  expect(await exists(join(folder, "workspace-map.json"))).toBe(false);
  expect(await webMap()).toContain(shopApi.projectId);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) await move.screenshot({ path: "screenshots/desktop-21-workspace-hand-over-move-confirm.png" });

  await confirm.getByRole("button", { name: "Move them" }).click();
  await expect(move.getByRole("status")).toContainText("1 Hand-over was moved into this Workspace.");

  const file = JSON.parse(await readFile(join(folder, "workspace-map.json"), "utf8")) as { schemaVersion: number; handOvers: object[] };
  expect(file.schemaVersion).toBe(4);
  expect(file.handOvers).toEqual([
    { from: { projectId: web.projectId, featureId: LOG_IN }, to: { projectId: shopApi.projectId, featureId: SESSION }, unverified: true },
  ]);
  const left = await webMap();
  expect(left).not.toContain(shopApi.projectId);
  expect(left).toContain(pay.projectId);

  // The map draws the same Hand-over, now read from the Workspace, and the moved one waits for review, unverified as it was.
  await page.reload();
  await expect(arrow).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Written by an Agent, not verified" }).locator("[data-review-hand-over]")).toContainText(
    "Log in in shop-web goes on to Issue a session in shop-api",
  );
  await expect(page.locator("[data-move-entry]")).toHaveCount(0);
  await expect(page.locator("[data-unplaced-entry]")).toHaveCount(1);
});
