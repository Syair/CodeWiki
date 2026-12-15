import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page, type Request } from "@playwright/test";
import { blockingViolations, buttonsSettled } from "./helpers";

/**
 * Journey: the Workspace impact view (COD-309). A change in one member is
 * analysed by the same V1 routes an Agent uses, and the view keeps direct
 * changes apart from what they may reach in another member, each with its
 * evidence, which detail expands on demand.
 *
 * Real analysis: this spec builds two git checkouts, a provider with an HTTP
 * route and a consumer that calls it and depends on its package, each with a
 * Feature map, and a second commit in the provider; the summary and detail
 * are the real routes' answers. Faked: only the partial, truncated empty
 * result, which needs bounds a fixture cannot reach, and a held summary for
 * cancel and navigation (the real request is delayed, then continued).
 * Everything is removed when done.
 */

let origin: string;
let api: APIRequestContext;
let scratch: string;
let workspaceId: string;
let otherId: string;
const paths: string[] = [];
const checkouts: Record<"provider" | "consumer", { path: string; projectId: string }> = {} as never;

const NAME = "E2E impact";
const OTHER = "E2E impact other";
const ROUTE = "app/api/orders/route.ts";
const FEATURES = {
  provider: { id: "01M9QP0000000000000000000A", name: "Serve orders" },
  consumer: { id: "01M9QP0000000000000000000B", name: "Load orders" },
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=impact@example.test", "-c", "user.name=Impact", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

function featureMap(mapId: string, feature: { id: string; name: string }, file: string) {
  return JSON.stringify({
    schemaVersion: 3,
    mapId,
    appScope: "A shop.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [
      {
        featureId: feature.id,
        name: feature.name,
        handsOverTo: [],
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

const write = (method: "post" | "delete", url: string, data: object) => api[method](url, { data, headers: { Origin: origin } });

async function checkout(name: string, files: Record<string, string>, mapId: string, feature: { id: string; name: string }, cited: string) {
  const path = join(scratch, name);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(path, file, ".."), { recursive: true });
    await writeFile(join(path, file), text);
  }
  await writeFile(join(path, ".gitignore"), ".codewiki/\n");
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(join(path, ".codewiki", "feature-map.json"), featureMap(mapId, feature, cited));
  git(path, "init", "-b", "main");
  git(path, "add", "-A");
  git(path, "commit", "-m", "Initial");
  expect((await write("post", "/api/projects", { path, name })).ok()).toBe(true);
  paths.push(path);
  expect((await write("post", "/api/projects/id", { path })).ok()).toBe(true);
  return path;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  origin = baseURL!;
  api = await playwright.request.newContext({ baseURL });
  scratch = await mkdtemp(join(tmpdir(), "cw-impact-"));
  const provider = await checkout(
    "impact-api",
    { [ROUTE]: "export function GET() { return new Response('one'); }\n", "package.json": '{"name":"@e2e/impact-api"}\n' },
    "01M9QP00000000000000000M0A",
    FEATURES.provider,
    ROUTE,
  );
  const consumer = await checkout(
    "impact-web",
    {
      "client.ts": 'export function load() {\n  return fetch("/api/orders");\n}\n',
      "package.json": '{"name":"@e2e/impact-web","dependencies":{"@e2e/impact-api":"workspace:*"}}\n',
      "test/client.test.ts": 'import { load } from "../client";\nload();\n',
    },
    "01M9QP00000000000000000M0B",
    FEATURES.consumer,
    "client.ts",
  );
  // The change under analysis: the provider's route, in a second commit.
  await writeFile(join(provider, ROUTE), "export function GET() { return new Response('two'); }\n");
  git(provider, "commit", "-am", "Change the route");

  const created = await write("post", "/api/workspaces", { name: NAME, members: [provider, consumer], location: join(scratch, "ws") });
  expect(created.ok()).toBe(true);
  workspaceId = ((await created.json()) as { id: string }).id;
  const other = await write("post", "/api/workspaces", { name: OTHER, members: [consumer], location: join(scratch, "ws2") });
  expect(other.ok()).toBe(true);
  otherId = ((await other.json()) as { id: string }).id;
  const registry = (await (await api.get("/api/projects")).json()) as { projects: { path: string; projectId: string }[] };
  for (const [key, path] of [["provider", provider], ["consumer", consumer]] as const) {
    checkouts[key] = { path, projectId: registry.projects.find((project) => project.path === path)!.projectId };
  }
});

test.afterAll(async () => {
  for (const id of [workspaceId, otherId]) if (id) await write("delete", "/api/workspaces", { id });
  for (const path of paths) await write("delete", "/api/projects", { path });
  await api.dispose();
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const impactUrl = (id = workspaceId) => `/w/${encodeURIComponent(id)}/impact`;
const region = (page: Page) => page.getByRole("region", { name: "Workspace impact" });

/** Every request the page sends that is not a read, but for the two impact routes. */
function writesOf(page: Page): Request[] {
  const writes: Request[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() !== "GET" && request.method() !== "HEAD" && !url.pathname.startsWith("/api/workspaces/impact")) writes.push(request);
  });
  return writes;
}

/** A digest of everything an analysis must leave untouched: maps, Workspace map, policies, and both checkouts' git state. */
async function untouched(): Promise<string> {
  const parts: string[] = [];
  for (const { path } of Object.values(checkouts)) {
    for (const file of ["feature-map.json", "policy.json"]) parts.push(await readFile(join(path, ".codewiki", file), "utf8").catch(() => ""));
    parts.push(git(path, "status", "--porcelain"), git(path, "rev-parse", "HEAD"));
  }
  parts.push(await readFile(join(scratch, "ws", "workspace-map.json"), "utf8").catch(() => "none"));
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/** Wait for every finite, running animation; an endless or paused one never finishes, and is not waited on. */
async function transitionsDone(page: Page) {
  const pending = await page.evaluate(async () => {
    const all = document.getAnimations();
    const waited = all.filter(
      (animation) => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity,
    );
    const done = await Promise.race([
      Promise.all(waited.map((animation) => animation.finished.catch(() => null))).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    return done
      ? []
      : waited
          .filter((animation) => animation.playState !== "finished")
          .map((animation) => `${animation.playState} ${(animation as CSSAnimation).animationName ?? (animation as CSSTransition).transitionProperty} ${(animation.effect as KeyframeEffect | null)?.target?.outerHTML.slice(0, 200)}`);
  });
  if (pending.length) console.log("unfinished animations:", pending);
}

async function shot(page: Page, name: string) {
  if (!process.env.CODEWIKI_SHOTS) return;
  await transitionsDone(page);
  await page.screenshot({ path: `screenshots/${name}.png`, mask: [page.locator("main .font-mono").filter({ hasText: /^[A-Z]:\\|^\/(?:Users|home|tmp)\// })] });
}

async function bothThemes(page: Page, name: string, scope?: string) {
  await buttonsSettled(page);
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

/** No sideways scroll in the document, nor inside `scroller`. */
async function fitsSideways(page: Page, scroller: Locator, what: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${what}: document`).toBeLessThanOrEqual(0);
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth), `${what}: scroller`).toBeLessThanOrEqual(1);
}

async function open(page: Page, query = "") {
  await page.goto(`${impactUrl()}${query}`);
  await expect(page.getByRole("heading", { level: 1, name: "Impact" })).toBeVisible();
  await buttonsSettled(page);
}

async function analyse(page: Page) {
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/workspaces/impact");
  await page.getByRole("button", { name: "Analyse impact" }).click();
  return answered;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
});

test("the two guarded impact routes accept compact reads and reject other scopes and unissued ids", async () => {
  const before = await untouched();
  const url = "/api/workspaces/impact";
  const detail = url + "/detail";
  const request = {
    version: 1, workspaceId, member: checkouts.provider.projectId,
    input: { kind: "seeds", seeds: [{ kind: "file", path: ROUTE }] },
  };
  const skip = await write("post", url, { ...request, mode: "auto", signals: { scope: "local", risk: "low", consumers: "known" } });
  expect(await skip.json()).toMatchObject({ selected: "independent", context: null, candidates: [] });
  const response = await write("post", url, { ...request, mode: "hint" });
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect((await response.body()).byteLength).toBeLessThanOrEqual(3072);
  const hint = await response.json();
  expect(hint.context.id).toMatch(/^ih_/);
  const id = hint.candidates[0].id;
  const body = { version: 1, workspaceId, mode: "expand", context: hint.context, ids: [id, id] };
  const expanded = await write("post", detail, body);
  expect(expanded.status()).toBe(200);
  expect((await expanded.body()).byteLength).toBeLessThanOrEqual(6144);
  expect(await expanded.json()).toMatchObject({ gaps: hint.gaps, items: [{ id }], hintOmitted: hint.omitted });
  expect((await write("post", detail, { ...body, workspaceId: otherId })).status()).toBe(400);
  expect((await write("post", detail, { ...body, ids: ["c_" + "f".repeat(24)] })).status()).toBe(400);
  for (const [path, data] of [[url, { ...request, mode: "hint" }], [detail, body]] as const) {
    const refused = await api.post(path, { data, headers: { Origin: "https://outside.example" } });
    expect(refused.status()).toBe(403);
  }
  expect(await untouched()).toBe(before);
});

test("a selected Feature prefills Impact, waits for a click and returns to the same map selection", async ({ page }) => {
  test.setTimeout(150_000);
  const selected = FEATURES.consumer;
  const map = `/w/${workspaceId}/map?m=${checkouts.consumer.projectId}&f=${selected.id}`;
  let analyses = 0;
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/workspaces/impact") analyses++; });
  await page.goto(map);
  const detail = page.locator("[data-selected-feature]");
  await detail.getByRole("link", { name: "Analyse impact" }).click();
  const member = page.getByRole("combobox", { name: "Project" });
  const feature = page.getByRole("combobox", { name: "Feature" });
  await expect(member.locator("option:checked")).toHaveText("impact-web");
  await expect(feature).toHaveValue(selected.id);
  const memberId = await member.inputValue();
  await page.reload();
  await expect(feature).toHaveValue(selected.id);
  await buttonsSettled(page);
  expect(analyses).toBe(0);
  const reply = await analyse(page);
  expect(reply.status()).toBe(200);
  expect(reply.request().postDataJSON()).toMatchObject({
    member: memberId, input: { kind: "seeds", seeds: [{ kind: "feature", featureId: selected.id }] },
  });
  await expect(page.locator("[data-impact-summary]")).toBeVisible();
  await page.reload();
  await expect(member).toHaveValue(memberId);
  await expect(feature).toHaveValue(selected.id);
  expect(analyses).toBe(1);
  await page.getByRole("link", { name: "Back to selected Feature" }).click();
  await expect(page).toHaveURL(map);
  await expect(detail).toContainText(selected.name);
});

test("a commit in one member shows its direct changes and what it may reach in the other, with typed paths and exact links", async ({ page }) => {
  const before = await untouched();
  const writes = writesOf(page);
  await open(page);
  await expect(page.getByRole("navigation", { name: "Workspace sections" }).getByRole("link", { name: "Impact" })).toHaveAttribute("aria-current", "page");
  await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "impact-api" });
  await bothThemes(page, "desktop-20-workspace-impact-form");

  const response = await analyse(page);
  const summary = (await response.json()) as { items: { reach: string }[]; context: object | null };
  expect(summary.context).not.toBeNull();
  const direct = region(page).getByRole("region", { name: "Direct changes in impact-api" });
  const downstream = region(page).getByRole("region", { name: "Downstream in impact-web" });
  await expect(direct).toBeVisible();
  await expect(downstream).toBeVisible();
  await expect(direct).toContainText(`Feature “${FEATURES.provider.name}”`);
  await expect(downstream).toContainText(`Feature “${FEATURES.consumer.name}”`);
  await expect(downstream).toContainText("HTTP call");
  // The count the view states is the summary's own.
  const direct_ = summary.items.filter(({ reach }) => reach === "direct").length;
  await expect(page.locator("[data-impact-verdict]")).toContainText(`${direct_} direct, ${summary.items.length - direct_} downstream`);
  await expect(page.locator("[data-impact-basis]")).toContainText("commits");
  // Inputs, not results, are in the URL.
  await expect(page).toHaveURL(/\/impact\?member=im_[0-9a-f]{64}&mode=commits&base=HEAD(~|%7E)1&head=HEAD$/);

  // A Feature link goes through the exact-checkout step and lands on that member's own Feature.
  const link = direct.getByRole("link", { name: new RegExp(FEATURES.provider.name) });
  const href = new URL((await link.getAttribute("href"))!, origin);
  expect(href.pathname).toBe(`${impactUrl()}/open`);
  expect(href.searchParams.get("p")).toBe(checkouts.provider.projectId);
  expect(href.searchParams.get("c")).toMatch(/^[0-9a-f]{64}$/);
  await bothThemes(page, "desktop-20-workspace-impact-summary", "[aria-labelledby='impact-result-title']");

  // Evidence, expanded through the same detail route an Agent uses.
  const detailAnswer = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/workspaces/impact/detail");
  const toggle = downstream.getByRole("button", { name: "Show evidence" }).first();
  await toggle.click();
  const detail = (await (await detailAnswer).json()) as { evidence: { kind: string }[] };
  const panel = downstream.getByRole("region", { name: "Evidence detail" });
  await expect(panel.getByRole("heading", { name: "Evidence detail" })).toBeFocused();
  for (const kind of new Set(detail.evidence.map(({ kind }) => kind))) {
    await expect(panel.locator(`[data-impact-evidence='${kind}']`).first()).toBeVisible();
  }
  await bothThemes(page, "desktop-20-workspace-impact-detail", "[aria-labelledby='impact-result-title']");
  await page.keyboard.press("Tab");
  await panel.getByRole("button", { name: "Close evidence detail" }).click();
  await expect(toggle).toBeFocused();

  await link.click();
  await expect(page).toHaveURL(new RegExp(`/p/${checkouts.provider.projectId}/wiki/features/[^/?]+--${FEATURES.provider.id}\\?checkout=[0-9a-f]{64}$`));
  await expect(page.getByRole("heading", { name: FEATURES.provider.name }).first()).toBeVisible();

  // Read-only throughout: only the two impact routes were asked, and nothing on disk moved.
  expect(writes.map((request) => `${request.method()} ${request.url()}`)).toEqual([]);
  expect(await untouched()).toBe(before);
});

test("evidence that moved since the summary marks it stale and offers an explicit rerun", async ({ page }) => {
  await open(page);
  await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "impact-api" });
  await analyse(page);
  const downstream = region(page).getByRole("region", { name: "Downstream in impact-web" });
  await expect(downstream).toBeVisible();
  // The consumer's call site is edited after the summary read it.
  const client = join(checkouts.consumer.path, "client.ts");
  const original = await readFile(client, "utf8");
  await writeFile(client, original.replace("return fetch", "return  fetch"));
  try {
    const refused = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/workspaces/impact/detail");
    await downstream.getByRole("button", { name: "Show evidence" }).first().click();
    expect((await refused).status()).toBe(409);
    await expect(page.locator("[data-impact-stale]")).toBeVisible();
    await expect(page.getByRole("region", { name: "Evidence detail" })).toHaveCount(0);
    for (const button of await page.getByRole("button", { name: "Show evidence" }).all()) await expect(button).toBeDisabled();
    await bothThemes(page, "desktop-20-workspace-impact-stale", "[aria-labelledby='impact-result-title']");
    const rerun = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/workspaces/impact");
    await page.getByRole("button", { name: "Run the analysis again" }).click();
    expect((await rerun).status()).toBe(200);
    await expect(page.locator("[data-impact-stale]")).toHaveCount(0);
  } finally {
    await writeFile(client, original);
  }
});

test("a partial, truncated empty result is never read as safe (faked bounds)", async ({ page }) => {
  await open(page, "?mode=seeds&seeds=" + encodeURIComponent(JSON.stringify([{ kind: "file", path: "src/never-read.ts" }])));
  // Faked: bounds a fixture cannot reach. The shape is the V1 summary's.
  await page.route("**/api/workspaces/impact", async (route) => {
    const real = await route.fetch();
    const summary = (await real.json()) as Record<string, unknown>;
    await route.fulfill({
      json: {
        ...summary,
        items: [],
        evidence: [],
        omittedItems: 4,
        coverage: [
          { stage: "references", status: "truncated", code: "scan-files", count: 12 },
          { stage: "http", status: "not-scanned", code: "deadline" },
        ],
      },
    });
  });
  await analyse(page);
  const verdict = page.locator("[data-impact-verdict]");
  await expect(verdict).toHaveAttribute("data-impact-verdict", "partial");
  await expect(verdict).toContainText("this is not a finding that the change is safe");
  await expect(verdict).not.toContainText(/safe to change/i);
  await expect(page.locator("[data-impact-coverage]")).toContainText("Truncated by a limit");
  await bothThemes(page, "desktop-20-workspace-impact-partial", "[aria-labelledby='impact-result-title']");
});

test("Cancel and leaving stop the live analysis, and another Workspace's view starts clean", async ({ page }) => {
  await open(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/workspaces/impact", async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  const failed = page.waitForEvent("requestfailed", (r) => new URL(r.url()).pathname === "/api/workspaces/impact");
  await page.getByRole("button", { name: "Analyse impact" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await failed;
  await expect(page.getByText("Cancelled. No result was kept.")).toBeVisible();

  const left = page.waitForEvent("requestfailed", (r) => new URL(r.url()).pathname === "/api/workspaces/impact");
  await page.getByRole("button", { name: "Analyse impact" }).click();
  await page.getByRole("navigation", { name: "Workspace sections" }).getByRole("link", { name: "Overview" }).click();
  await left;
  release();
  // Another Workspace's Impact holds nothing of this one.
  await page.goto(impactUrl(otherId));
  await expect(page.getByRole("heading", { level: 1, name: "Impact" })).toBeVisible();
  await expect(page.locator("[data-impact-verdict]")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(/^im_[0-9a-f]{64}$/);
});

test("the CLI equivalent is copyable for POSIX shells and PowerShell, and copies no local path", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "impact-api" });
  const cli = page.locator("[data-impact-cli]");
  await cli.getByText("The same analysis from a terminal").click();
  const text = cli.locator("[data-impact-cli-text]");
  await expect(text).toContainText("WORKSPACE_DIR='<workspace-save-location>'");
  await expect(text).toContainText(/--member 'im_[0-9a-f]{64}' commits 'HEAD~1' 'HEAD'/);
  await cli.getByRole("button", { name: "Copy command" }).click();
  // The system clipboard may hand back CRLF on Windows.
  const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
  expect(copied).toBe(await text.textContent());
  expect(copied).not.toContain(scratch);
  await cli.getByRole("radio", { name: "PowerShell" }).check();
  await expect(text).toContainText("$WorkspaceDir = '<workspace-save-location>'");
  await bothThemes(page, "desktop-20-workspace-impact-cli", "[data-impact-cli]");
});

test("the view fits a phone in both themes, summary and evidence included", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "impact-api" });
  await analyse(page);
  const downstream = region(page).getByRole("region", { name: "Downstream in impact-web" });
  await downstream.getByRole("button", { name: "Show evidence" }).first().click();
  await expect(downstream.getByRole("region", { name: "Evidence detail" })).toBeVisible();
  await page.locator("[data-impact-cli]").getByText("The same analysis from a terminal").click();
  await fitsSideways(page, region(page), "impact region");
  await fitsSideways(page, page.locator("[data-impact-cli-text]"), "CLI line");
  await fitsSideways(page, downstream.getByRole("region", { name: "Evidence detail" }), "evidence detail");
  await bothThemes(page, "mobile-20-workspace-impact-summary", "[aria-labelledby='impact-result-title']");
});
