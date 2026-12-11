import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { blockingViolations } from "./helpers";

/**
 * Journey: a Workspace's **Connection**s (COD-288). Repo A's "Check out"
 * publishes to the order-sync workflow, an **External**, which triggers repo
 * B's "Fulfil an order". A person adds both Connections on the Workspace
 * Feature map, the first citing the symbol in repo A that publishes, and
 * sees the two read as one path when either Feature or the External is
 * selected. A citation that does not resolve is refused by name; an edit
 * and a removal land in `workspace-map.json`; and removing the External
 * names the Connection that goes with it first.
 *
 * The suite's server reads the machine's registry, so this spec registers
 * two scratch checkouts, each a git repository with one commit, and a
 * workspace over them, and removes all three when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
const paths: string[] = [];
const made: string[] = [];

const PUBLISH = "export function publishOrder(id: string) {\n  return fetch(`https://n8n.example/hook/${id}`);\n}\n";

/** A Feature map of one Feature, written as a person would commit it. */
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

/** Register a scratch checkout with one committed source file, a Project id and a Feature map of one Feature. */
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
  return path;
}

let members: string[];
let folder: string;
let workspaceId: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "codewiki-e2e-connections-"));
  members = [
    await checkout("shop-web", "01M9CN00000000000000000M0A", "01M9CN0000000000000000000A", "Check out"),
    await checkout("shop-api", "01M9CN00000000000000000M0B", "01M9CN0000000000000000000B", "Fulfil an order"),
  ];
  folder = join(scratch, "shop");
  const created = await api.post("/api/workspaces", {
    data: { name: "E2E connections", members, location: folder },
    headers: { Origin: origin },
  });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  made.push(workspaceId);
  const external = await api.post(`/api/workspaces/externals?id=${encodeURIComponent(workspaceId)}`, {
    data: { baseRevision: "none", key: "n8n:order-sync", kind: "workflow", name: "Order sync workflow" },
    headers: { Origin: origin },
  });
  expect(external.ok()).toBe(true);
});

test.afterAll(async () => {
  for (const id of made) await api.delete("/api/workspaces", { data: { id }, headers: { Origin: origin } });
  for (const path of paths) await api.delete("/api/projects", { data: { path }, headers: { Origin: origin } });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true });
});

type Saved = {
  schemaVersion: number;
  connections: { connectionId: string; verb: string; note: string; evidence: { capture: { state: string } }[] }[];
};
const saved = async () => JSON.parse(await readFile(join(folder, "workspace-map.json"), "utf8")) as Saved;

/** Click the button that opens the form until it is there: a click the instant a route paints can land before hydration. */
async function openAddForm(page: Page) {
  const form = page.getByRole("form", { name: "Add a Connection" });
  await expect(async () => {
    if (!(await form.isVisible())) await page.getByRole("button", { name: "Add Connection" }).click();
    await expect(form).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return form;
}

const PUBLISHES = "Check out in shop-web publishes to Order sync workflow.";
const TRIGGERS = "Order sync workflow triggers Fulfil an order in shop-api.";

test("Check out in repo A publishes to a workflow that triggers Fulfilment in repo B, read as one path", async ({ page }) => {
  // A dozen map reads, each re-judging the evidence against both checkouts: ~40s on a
  // quiet machine, past the 60s budget on a loaded CI runner.
  test.slow();
  const mapUrl = `/w/${encodeURIComponent(workspaceId)}/map`;
  await page.goto(mapUrl);
  await expect(page.getByRole("heading", { level: 1, name: "E2E connections: Feature map" })).toBeVisible();
  const editor = page.locator("[data-connections-editor]");
  await expect(editor.locator("[data-no-connections]")).toBeVisible();

  // A citation that does not resolve in repo A's checkout is refused by name, and nothing is written.
  let form = await openAddForm(page);
  await form.getByLabel("From", { exact: true }).selectOption({ label: "Check out" });
  await form.getByLabel("Verb", { exact: true }).selectOption({ label: "publishes to" });
  await form.getByLabel("To", { exact: true }).selectOption({ label: "Order sync workflow (n8n:order-sync)" });
  await form.getByLabel("Note", { exact: true }).fill("Every placed order is posted to the n8n webhook.");
  await form.getByRole("button", { name: "Cite code" }).click();
  await form.getByLabel("Member", { exact: true }).selectOption({ label: "shop-web" });
  await form.getByLabel("Path", { exact: true }).fill("src/publish.ts");
  await form.getByLabel("Symbol or lines", { exact: true }).fill("noSuchFunction");
  await form.getByRole("button", { name: "Add Connection" }).click();
  await expect(form.getByRole("alert")).toHaveText("shop-web: src/publish.ts#noSuchFunction: symbol does not resolve.");
  expect((await saved()).connections).toEqual([]);

  // The symbol that publishes resolves, and is captured against repo A's commit.
  await form.getByLabel("Symbol or lines", { exact: true }).fill("publishOrder");
  await expect(form.locator("[data-connection-preview]")).toContainText(PUBLISHES);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await editor.screenshot({ path: "screenshots/desktop-17-workspace-connection-editor.png" });
  }
  await form.getByRole("button", { name: "Add Connection" }).click();
  await expect(editor.locator("[data-connection]")).toHaveCount(1);
  const first = (await saved()).connections[0]!;
  expect(first).toMatchObject({ verb: "publishes-to", note: "Every placed order is posted to the n8n webhook." });
  expect(first.evidence.map((entry) => entry.capture.state)).toEqual(["captured"]);
  expect((await saved()).schemaVersion).toBe(4);

  // The workflow triggers repo B's Feature: a note-only Connection, with no code to cite.
  form = await openAddForm(page);
  await form.getByLabel("From", { exact: true }).selectOption({ label: "Order sync workflow (n8n:order-sync)" });
  await form.getByLabel("Verb", { exact: true }).selectOption({ label: "triggers" });
  await form.getByLabel("To", { exact: true }).selectOption({ label: "Fulfil an order" });
  await form.getByRole("button", { name: "Add Connection" }).click();
  await expect(editor.locator("[data-connection]")).toHaveCount(2);

  // Each is its own arrow, labelled with its verb, and a screen reader hears each as a sentence.
  await expect(page.locator("[data-arrow-kind='connection']")).toHaveCount(2);
  await expect(page.locator("[data-connection-label]")).toHaveText(["publishes to", "triggers"]);
  const drawn = page.locator("[data-connections-drawn]");
  await expect(drawn.getByLabel(PUBLISHES, { exact: true })).toBeVisible();
  await expect(drawn.getByLabel(TRIGGERS, { exact: true })).toBeVisible();

  // Selecting repo A's Feature lights the path through the External to repo B's.
  await page.locator("[data-feature-box='Check out']").click();
  await expect(page).toHaveURL(/[?&]f=01M9CN0000000000000000000A/);
  await expect(page.locator("[data-arrow-kind='connection'][data-emphasis='lit']")).toHaveCount(2);
  await expect(page.locator("[data-external-box='n8n:order-sync']")).toHaveAttribute("data-emphasis", "lit");
  await expect(page.locator("[data-feature-box='Fulfil an order']")).toHaveAttribute("data-emphasis", "lit");
  const panel = page.locator("[data-selected-feature]");
  await expect(panel.locator("[data-connections-out]").getByLabel(PUBLISHES, { exact: true })).toContainText(
    "Every placed order is posted to the n8n webhook.",
  );
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator("[data-flow-diagram]").screenshot({ path: "screenshots/desktop-18-workspace-map-connection-path.png" });
    await page.screenshot({ path: "screenshots/desktop-18b-workspace-map-connection-path-page.png", fullPage: true });
  }

  // Repo B's Feature lists the Connection that reaches it.
  await page.locator("[data-feature-box='Fulfil an order']").click();
  await expect(page.locator("[data-selected-feature] [data-connections-in]").getByLabel(TRIGGERS, { exact: true })).toBeVisible();

  // Selecting the External lists both, and lights the same path.
  await page.locator("[data-external-box='n8n:order-sync']").click();
  const external = page.locator("[data-selected-external='n8n:order-sync']");
  await expect(external.locator("[data-connections-in]").getByLabel(PUBLISHES, { exact: true })).toBeVisible();
  await expect(external.locator("[data-connections-out]").getByLabel(TRIGGERS, { exact: true })).toBeVisible();
  await expect(page.locator("[data-feature-box='Check out']")).toHaveAttribute("data-emphasis", "lit");

  // Repo A's symbol that publishes changes: the Connection is marked Stale on its line and in the
  // External's panel, which names the citation whose code changed (COD-290).
  const publishFile = join(members[0]!, "src", "publish.ts");
  await writeFile(publishFile, PUBLISH.replace("return fetch(", "return void fetch("));
  const openExternal = async () => {
    await page.goto(mapUrl);
    await page.locator("[data-external-box='n8n:order-sync']").click();
    await expect(external).toBeVisible();
  };
  await openExternal();
  await expect(page.locator("[data-connection-label][data-connection-drift='stale']")).toHaveText("publishes to · changed");
  const reaching = external.locator("[data-connections-in]");
  await expect(reaching.locator("[data-connection-drift='stale']")).toHaveText("Stale evidence");
  await expect(reaching.locator("[data-cited='src/publish.ts # publishOrder']")).toContainText("Changed since it was captured");
  await expect(external.locator("[data-connections-out] [data-connection-drift]")).toHaveCount(0);
  expect(await blockingViolations(page)).toEqual([]);
  if (process.env.CODEWIKI_SHOTS) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: "screenshots/desktop-19-workspace-connection-drift.png", fullPage: true });
  }

  // Re-verify captures the citation again through the write that edits it, and the mark clears.
  const captured = (await saved()).connections[0]!.evidence[0]!.capture;
  await reaching.getByRole("button", { name: /^Re-verify: Check out in shop-web publishes to/ }).click();
  await expect(page.locator("[data-connection-drift]")).toHaveCount(0);
  await expect(page.locator("[data-connection-label]")).toHaveText(["publishes to", "triggers"]);
  expect((await saved()).connections[0]!.evidence[0]!.capture).not.toEqual(captured);

  // The symbol is removed: the evidence is Broken, and it is edited rather than re-verified.
  await writeFile(publishFile, "export const nothing = 0;\n");
  await openExternal();
  await expect(page.locator("[data-connection-label][data-connection-drift='broken']")).toHaveText("publishes to · broken");
  await expect(reaching.locator("[data-connection-drift='broken']")).toHaveText("Broken evidence");
  await expect(reaching.locator("[data-connection-broken-hint]")).toBeVisible();
  await expect(reaching.getByRole("button", { name: /^Re-verify/ })).toHaveCount(0);
  await writeFile(publishFile, PUBLISH);

  // An edit keeps the Connection's id.
  await page.goto(mapUrl);
  await editor.getByRole("button", { name: `Edit: ${TRIGGERS}` }).click();
  const edit = page.getByRole("form", { name: "Edit the Connection" });
  await edit.getByLabel("Note", { exact: true }).fill("Runs within a minute of the order.");
  await edit.getByRole("button", { name: "Save Connection" }).click();
  await expect(edit).toHaveCount(0);
  await expect(editor.locator("[data-connection]").nth(1)).toContainText("Runs within a minute of the order.");
  const afterEdit = (await saved()).connections;
  expect(afterEdit.map((connection) => connection.connectionId)).toEqual([first.connectionId, expect.any(String)]);
  expect(afterEdit[1]!.note).toBe("Runs within a minute of the order.");

  // Removing one takes it off the map and out of the file.
  await editor.getByRole("button", { name: `Remove: ${PUBLISHES}` }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove Connection" }).click();
  await expect(page.locator("[data-arrow-kind='connection']")).toHaveCount(1);
  expect((await saved()).connections.map((connection) => connection.verb)).toEqual(["triggers"]);

  // Removing the External names the Connection that goes with it, then removes both.
  await page.locator("[data-externals-editor]").getByRole("button", { name: "Remove Order sync workflow" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-removed-with]")).toContainText(TRIGGERS);
  await dialog.getByRole("button", { name: "Remove External" }).click();
  await expect(page.locator("[data-arrow-kind='connection']")).toHaveCount(0);
  const end = await saved();
  expect(end.connections).toEqual([]);
});
